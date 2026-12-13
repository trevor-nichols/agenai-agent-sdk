// ------------------------------------------------------------------------------------------------
//                outcomeMatrix.test.ts - Every public operation against every outcome of its native or store call
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { AgentHostCleanupError, AgentHostError, createAgentHost, type AgentHost } from "../src/index.js";
import { hasCanary } from "./support/census.js";
import { MATRIX_CANARY, createMatrixProvider, type Cell } from "./support/matrixProvider.js";
import { REQUEST_TIMEOUT_MS, ROWS, SESSION, type Row, type Run } from "./support/matrixRows.js";
import { createMatrixStore } from "./support/matrixStore.js";
import { cwd } from "./fixtures.js";

const CELLS: readonly Cell[] = ["settled", "refused", "accepted", "thrown", "pending", "hostile", "nested"];
const THROWING: readonly Cell[] = ["thrown", "hostile", "nested"];
/** Runs only the cells whose `operation x cell` label matches, to read one cell's result alone. */
const ONLY = process.env.AGENT_HOST_MATRIX_ONLY === undefined ? undefined : new RegExp(process.env.AGENT_HOST_MATRIX_ONLY, "u");

/** `instanceof` that a leaked hostile value cannot break: its throw is itself the leak the cell reports. */
const isA = (value: unknown, type: abstract new (...args: never[]) => unknown) => {
  try {
    return value instanceof type;
  } catch {
    return false;
  }
};

/** `work`'s value, or `fallback` once `ms` pass; the timer is cleared either way. */
async function bounded<Value, Fallback>(work: Promise<Value>, ms: number, fallback: Fallback): Promise<Value | Fallback> {
  const timer = new AbortController();
  try {
    return await Promise.race([work, delay(ms, fallback, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

/** Disposes until it settles, retrying every cleanup owner; `false` when a disposal stays pending behind work it must recover. */
async function disposeFully(host: AgentHost): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const outcome = await bounded(host.dispose().then(() => "done" as const, (error: unknown) => error), 1_000, "stalled" as const);
    if (outcome === "done") return true;
    if (outcome === "stalled") return false;
    if (isA(outcome, AgentHostCleanupError)) await bounded((outcome as AgentHostCleanupError).retryCleanup().catch(() => undefined), 1_000, undefined);
  }
  return false;
}

/** Provider text in a value, or a raw provider value that throws when inspected. */
function leaks(value: unknown): boolean {
  try {
    return hasCanary(value) || hasCanary(value, MATRIX_CANARY) || JSON.stringify(value ?? null).includes(MATRIX_CANARY);
  } catch {
    return true;
  }
}

async function runCell(row: Row, cell: Cell): Promise<string[]> {
  const provider = createMatrixProvider(row.target, cell, { heldTurn: row.held === true, ...(row.failingCloses === undefined ? {} : { failingCloses: row.failingCloses }) });
  const scripted = createMatrixStore(row.target, cell);
  const store = scripted.store;
  const limits = row.limits ?? (row.target === "answer" || row.target === "deadline" ? { requestTimeoutMs: REQUEST_TIMEOUT_MS } : {});
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.fake.definition], store, limits });
  const run: Run = { provider, host, instanceId: provider.fake.definition.instanceId, store, hosts: [] };
  const violations: string[] = [];
  const seen: unknown[] = [];
  const watching = new AbortController();
  void (async () => { for await (const state of host.watchAuthentication(run.instanceId, watching.signal)) seen.push(state); })().catch(() => undefined);
  await row.prepare?.(run);
  scripted.arm();
  const state: { status: "pending" | "fulfilled" | "rejected" } = { status: "pending" };
  const acted = row.act(run).then((value) => { state.status = "fulfilled"; seen.push(value); return value; },
    (error: unknown) => { state.status = "rejected"; seen.push(error); return error; });
  await delay(row.waitMs ?? 60);
  const live = (prefix: string) => [...provider.live.keys()].some((name) => name.startsWith(prefix));
  if (row.bounded === true && state.status === "pending") violations.push("still pending after its request deadlines");
  if (state.status === "fulfilled" && row.owned !== true && (live(row.target) || (row.settledBy ?? []).some(live))) violations.push("resolved while its native work is live");
  if (row.owned === true && live(row.target)
    && await host.openSession({ instanceId: run.instanceId, cwd, sessionId: "matrix:beside" }).then(() => true, () => false)) {
    violations.push("a session opened beside native work the host owns");
  }
  if (state.status === "rejected" && live(row.target) && !isA(await acted, AgentHostCleanupError)) violations.push("rejected without a cleanup owner while its call is live");
  const failedClose = provider.closes.unsettled > 0 || live("effect:steering");
  if ((failedClose || (["open", "resume"].includes(row.target) && THROWING.includes(cell))) && !row.operation.startsWith("dispose")) {
    const reused = await bounded(host.resumeSession(SESSION).then((handle) => handle === run.session, () => false), 200, false);
    if (reused) violations.push("a session handed out while its native close, cleanup or steering effect is unsettled");
  }
  const outcome = state.status === "rejected" ? await acted : undefined;
  if (row.opening !== undefined && isA(outcome, AgentHostCleanupError)) {
    const refused = await bounded(host.resumeSession(row.opening).then(() => false,
      (error: unknown) => isA(error, AgentHostError) && (error as AgentHostError).code === "agent_host_session_unsettled"), 1_000, false);
    if (!refused) violations.push("an opening's cleanup owner left its id free before its retry");
  }
  if (isA(outcome, AgentHostCleanupError) && !await bounded((outcome as AgentHostCleanupError).retryCleanup().then(() => true, () => true), 1_000, false)) {
    violations.push("retryCleanup stayed pending");
  }
  if (row.opening !== undefined) {
    const again = await bounded(host.resumeSession(row.opening).then(() => undefined, (error: unknown) => error), 1_000, "stalled" as const);
    if (again === "stalled" || (isA(again, AgentHostError) && (again as AgentHostError).code === "agent_host_session_unsettled")) {
      violations.push("the session id stayed claimed after its opening settled");
    }
  }
  for (const created of run.hosts) if (!await disposeFully(created)) violations.push("a created host's disposal stalled");
  if (!await disposeFully(host)) violations.push("disposal stalled behind work it must recover first");
  if (provider.liveAtRelease.some((names) => names.length > 0)) violations.push(`instance released while live: ${provider.liveAtRelease.flat().join(", ")}`);
  if (provider.live.size > 0) violations.push(`native work outlived disposal: ${[...provider.live.keys()].join(", ")}`);
  if (await bounded(acted.then(() => false), 1_000, true)) violations.push("the operation never settled");
  watching.abort();
  if (seen.some(leaks)) violations.push("provider text in a public value");
  return violations;
}

test("every public operation keeps the host's invariants for every outcome of its native call", { timeout: 300_000 }, async (t) => {
  const failures: string[] = [];
  const table: string[] = [];
  for (const row of ROWS) {
    const marks: string[] = [];
    for (const cell of CELLS) {
      const reason = row.inapplicable?.[cell];
      if (ONLY !== undefined && !ONLY.test(`${row.operation} x ${cell}`)) continue;
      if (reason !== undefined) {
        marks.push(`${cell}: n/a (${reason})`);
        continue;
      }
      const violations = await bounded(runCell(row, cell), 5_000, ["the cell stalled"]);
      marks.push(`${cell}: ${violations.length === 0 ? "ok" : violations.join("; ")}`);
      for (const violation of violations) failures.push(`${row.operation} x ${cell}: ${violation}`);
    }
    table.push(`${row.operation} (${row.target}): ${marks.join(" | ")}`);
  }
  t.diagnostic(table.join("\n"));
  assert.deepEqual(failures, []);
});
