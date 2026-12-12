// ------------------------------------------------------------------------------------------------
//                interleavings.test.ts - Seeded orderings of host operations against a paused provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";

import { AgentHostCleanupError, createAgentHost, type AgentHost, type AgentHostAuthenticationState, type AgentHostSession } from "../src/index.js";
import {
  OPERATIONS, checkDeadline, checkInvariants, checkRecovery, checkSettlement, observeOwnership, random,
  type Acquisitions, type Call, type CensusContext, type Operation,
} from "./support/census.js";
import { applicationHandlers } from "./support/censusCallbacks.js";
import { checkDeadlines, checkReleased } from "./support/censusLiveness.js";
import { PAIRS, describePair } from "./support/pausedPairs.js";
import { ALL_LATCHES, PAUSED_INSTANCE, createPausedProvider, type LatchOutcome, type PausedProvider } from "./support/pausedProvider.js";
import { cwd } from "./fixtures.js";

const SEEDS = Number(process.env.AGENT_HOST_INTERLEAVING_SEEDS ?? 240);
/** Replays one seed and reports every call's outcome, to read a violation's exact interleaving. */
const ONLY = process.env.AGENT_HOST_INTERLEAVING_SEED === undefined ? undefined : Number(process.env.AGENT_HOST_INTERLEAVING_SEED);
const STEPS = 40;
const REQUEST_TIMEOUT_MS = 2_000;
const IDLE_TTL_MS = 5_000;
const INPUTS = ["Interleave.", "Interleave expiring."] as const;
type Step = (typeof OPERATIONS)[number];
/** Each seed focuses on one family, so turns reach their requests and logins reach their cleanup. */
const FAMILIES: readonly (readonly Step[])[] = [
  ["run", "run", "run", "stream", "interrupt", "interrupt", "steer", "timeout", "timeout", "park", "resume", "close", "open",
    "resume_b", "run_b", "close_b", "retry"],
  ["login", "login", "respond", "cancel", "sign_out", "account", "catalog", "open", "timeout", "materialize", "close", "stream", "retry",
    "readiness", "startup"],
  OPERATIONS.filter((operation) => operation !== "dispose" && operation !== "sign_out_dispose"),
];
/** Disposal ends a seed's exploration, so it comes only in the second half, and rarely. */
const DISPOSE_CHANCE = 0.06;

const caller = new AsyncLocalStorage<Call>();
const flush = async () => { for (let index = 0; index < 6; index += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

async function runSeed(seed: number, tick: (milliseconds: number) => void) {
  const next = random(seed);
  const family = FAMILIES[seed % FAMILIES.length]!;
  const pick = <Value>(values: readonly Value[]) => values[Math.floor(next() * values.length)]!;
  const acquisitions: Acquisitions = new Map();
  const violations: string[] = [];
  const record = (rule: string, call?: Call) => {
    const entry = `${rule}${call ? ` <- ${call.operation}` : ""}`;
    if (!violations.includes(entry)) violations.push(entry);
  };
  const calls: Call[] = [];
  /** Each family meets every ordered pair of native operations on one resource, and a run without one. */
  const pair = PAIRS[Math.floor(seed / FAMILIES.length) % (PAIRS.length + 1)] ?? null;
  const provider: PausedProvider = createPausedProvider({ owner: () => caller.getStore(), latches: ALL_LATCHES, closeBound: true, pair,
    observer: observeOwnership(acquisitions, record, calls, () => provider.pending) });
  const limits = { maxLiveSessions: 1, idleTtlMs: IDLE_TTL_MS, requestTimeoutMs: REQUEST_TIMEOUT_MS, authenticationTimeoutMs: 4_000 };
  const hosts: AgentHost[] = [];
  for (let index = 0; index < 2; index += 1) {
    hosts.push(await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store, limits }));
  }
  hosts.push(await createAgentHost({ drivers: [provider.readinessDriver], instances: [provider.readinessDefinition], limits }));
  const host = hosts[0]!;
  /** `onEvent` callbacks the application holds at a turn's start until the seed's last phase. */
  const held = Promise.withResolvers<void>();
  const handles = [new Map<string, AgentHostSession>(), new Map<string, AgentHostSession>()];
  const acquiredBy = new Map<AgentHostSession, Call>();
  const cleanups: { readonly error: AgentHostCleanupError; readonly disposal: boolean; readonly host: number; readonly subject: string }[] = [];
  const streams: AsyncIterator<unknown>[] = [];
  const reads: { call: Call; controller: AbortController }[] = [];
  const states: AgentHostAuthenticationState[] = [];
  const watching = new AbortController();
  void (async () => { for await (const state of host.watchAuthentication(PAUSED_INSTANCE, watching.signal)) states.push(state); })().catch(() => undefined);
  const trace: string[] = [`pair ${describePair(pair)}`];
  const context: CensusContext = { provider, calls, states, acquisitions, record };
  const issue = (operation: Operation, subject: string, start: () => Promise<unknown>, on = 0, disposal = operation === "dispose") => {
    const used = handles[on]?.get(subject);
    const call: Call = { operation, subject, host: on, at: provider.now(), disposal, ...(used === undefined ? {} : { acquirer: acquiredBy.get(used) }) };
    calls.push(call);
    trace.push(`${operation}${["", "@b", "@c"][on]}(${subject})`);
    call.finished = caller.run(call, () => Promise.resolve().then(start)).then((value) => {
      call.settledAt = provider.now();
      call.settled = { ok: true, value };
      if (operation === "sign_out") call.signingOutLeft = provider.signOutsLive.has(on);
      if (operation === "close") {
        call.recordLeft = provider.stored.has(subject);
        if (acquisitions.get(subject)?.host === on) acquisitions.set(subject, { host: on, state: "closed" });
        handles[on]!.delete(subject);
      }
      if (operation === "resume") call.reused = handles[on]!.get(subject) === value;
      if ((operation === "open" || operation === "resume") && handles[on]!.get(subject) !== value) {
        handles[on]!.set(subject, value as AgentHostSession);
        acquiredBy.set(value as AgentHostSession, call);
        acquisitions.set(subject, { host: on, state: "handed" });
      }
    }, (error: unknown) => {
      call.settledAt = provider.now();
      call.settled = { ok: false, error };
      if (!(error instanceof AgentHostCleanupError)) return;
      const handle = operation === "run" && on === 0 ? handles[0]!.get(subject) : undefined;
      if (handle !== undefined && next() < 0.5) issue("run", subject, () => handle.run(pick(INPUTS), handlers(subject)));
      if (call.disposal === true && next() < 0.3) issue("retry", "cleanup", () => error.retryCleanup(), on, true);
      else cleanups.push({ error, disposal: call.disposal === true, host: on, subject });
    });
    return call;
  };
  /** A retry that fails leaves its cleanup owner retryable. */
  const retry = (cleanup: (typeof cleanups)[number]) => issue("retry", "cleanup", () => cleanup.error.retryCleanup().catch((error: unknown) => {
    cleanups.push(cleanup);
    throw error;
  }), cleanup.host, cleanup.disposal);
  /** The latest cleanup owner of this session on this host, retried from inside a turn's `onEvent` and awaited there. */
  const retryInCallback = (sessionId: string, on: number) => () => {
    const index = cleanups.findLastIndex((cleanup) => cleanup.subject === sessionId && cleanup.host === on);
    if (index < 0) return undefined;
    const call = retry(cleanups.splice(index, 1)[0]!);
    call.inCallback = true;
    return call.finished;
  };
  const handlers = (sessionId: string, on = 0) => applicationHandlers(next, held.promise, retryInCallback(sessionId, on));
  const read = (operation: "catalog" | "account", start: (signal: AbortSignal) => Promise<unknown>) => {
    const controller = new AbortController();
    reads.push({ call: issue(operation, "instance", () => start(controller.signal)), controller });
  };
  const latestFlow = () => [...states].reverse().find((state) => state.flowId !== null)?.flowId ?? "none";
  const operate = (operation: Step) => {
    const sessionId = pick(["s1", "s2"]);
    const handle = handles[0]!.get(sessionId);
    const other = handles[1]!.get(sessionId);
    switch (operation) {
      case "open": return issue(operation, sessionId, () => host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId,
        ...(next() < 0.5 ? { configuration: { model: "fake-model-2" } } : {}) }));
      case "resume": return issue(operation, sessionId, () => host.resumeSession(sessionId));
      case "resume_b": return issue("resume", sessionId, () => hosts[1]!.resumeSession(sessionId), 1);
      case "run": return handle && issue(operation, sessionId, () => handle.run(pick(INPUTS), handlers(sessionId)));
      case "run_b": return other && issue("run", sessionId, () => other.run(pick(INPUTS), handlers(sessionId, 1)), 1);
      case "stream": return handle && issue(operation, sessionId, async () => {
        const iterator = handle.stream(pick(INPUTS), handlers(sessionId))[Symbol.asyncIterator]();
        streams.push(iterator);
        const first = await iterator.next();
        return first.done ? "done" : first.value.type;
      });
      case "interrupt": return handle && issue(operation, sessionId, () => handle.interrupt());
      case "steer": return handle?.steer && issue(operation, sessionId, () => handle.steer!({ parts: [{ type: "text", text: "Steer." }] }));
      case "park": trace.push("park"); return tick(IDLE_TTL_MS);
      case "timeout":
        trace.push("timeout");
        for (const pending of reads.splice(0)) {
          pending.call.aborted = true;
          pending.controller.abort();
        }
        return tick(REQUEST_TIMEOUT_MS);
      case "close": return handle && issue(operation, sessionId, () => handle.close());
      case "close_b": return other && issue("close", sessionId, () => other.close(), 1);
      case "dispose": return issue(operation, "host", () => host.dispose());
      case "catalog": return read(operation, (signal) => host.listConfiguration(PAUSED_INSTANCE, signal));
      case "account": return read(operation, (signal) => host.getAuthentication(PAUSED_INSTANCE, signal));
      case "materialize": return issue(operation, "driver", () => createAgentHost({ drivers: [provider.failingDriver], instances: [provider.definition] }));
      case "login": return issue(operation, "flow", () => host.startAuthentication(PAUSED_INSTANCE, { flow: pick(["device_code", "terminal"] as const) }));
      case "respond": {
        const flowId = latestFlow();
        const data = provider.userCodes.get(flowId) ?? "WRONG";
        return issue(operation, flowId, () => host.respondToAuthentication(PAUSED_INSTANCE, { flowId, input: { kind: "terminal", data } }));
      }
      case "cancel": { const flowId = latestFlow(); return issue(operation, flowId, () => host.cancelAuthentication(PAUSED_INSTANCE, flowId)); }
      case "sign_out": return issue(operation, "instance", () => host.signOut(PAUSED_INSTANCE));
      case "retry": {
        const cleanup = cleanups.shift();
        return cleanup && retry(cleanup);
      }
      case "sign_out_dispose":
        issue("sign_out", "instance", () => host.signOut(PAUSED_INSTANCE));
        return issue("dispose", "host", () => host.dispose());
      case "readiness": {
        const controller = new AbortController();
        const call = issue("account", "readiness", () => hosts[2]!.getAuthentication(provider.readinessDefinition.instanceId, controller.signal), 2);
        call.enter = () => { call.aborted = true; controller.abort(); };
        return call;
      }
      case "startup": return issue("materialize", "startup", () => createAgentHost({ drivers: [provider.startupDriver], instances: provider.startupDefinitions }));
    }
  };
  const check = () => checkInvariants(context);
  const drain = async () => {
    for (let idle = 0, round = 0; round < 400 && idle < 4; round += 1) {
      const latch = provider.pending[0];
      if (latch === undefined) idle += 1;
      else {
        idle = 0;
        latch.release("succeed");
      }
      await flush();
      check();
    }
  };
  if (family === FAMILIES[0]) {
    issue("open", "s1", () => host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "s1" }));
    await drain();
  }
  for (let step = 0; step < STEPS; step += 1) {
    const before = [...provider.pending];
    const stepAt = provider.now();
    let operation: Step | null = null;
    if (provider.pending.length > 0 && next() < 0.6) {
      const latch = pick(provider.pending);
      const roll = next();
      const outcome: LatchOutcome = roll < 0.18 ? "fail" : roll < 0.26 ? "fail_owned" : "succeed";
      trace.push(`release ${latch.kind}(${latch.subject}) ${outcome}`);
      latch.release(outcome);
      const follow = latch.kind === "record_save" && outcome === "succeed" && step >= STEPS / 2 ? "dispose"
        : (latch.kind === "login" || latch.kind === "login_cleanup") && outcome !== "succeed" ? "open" : null;
      if (follow !== null && next() < 0.5) {
        const yields = Math.floor(next() * 12);
        for (let turn = 0; turn < yields; turn += 1) await Promise.resolve();
        trace.push(`${follow} after ${yields} microtasks`);
        operate(operation = follow);
      }
    } else if (step >= STEPS / 2 && next() < DISPOSE_CHANCE) {
      operate(operation = family === FAMILIES[1] && next() < 0.5 ? "sign_out_dispose" : "dispose");
    } else operate(operation = pick(family));
    await flush();
    if (operation === "timeout") checkDeadline(provider, before, stepAt, record);
    check();
  }
  held.resolve();
  await drain();
  // An answer in flight gets one fresh deadline, the next starts the turn's teardown, and an unconfirmed interruption waits one
  // more; a login that started late gets its full expiry.
  const loginRunning = () => ["starting", "waiting"].includes(states.at(-1)?.phase ?? "");
  for (let deadline = 0; deadline < 3 || (deadline < 8 && loginRunning()); deadline += 1) {
    tick(REQUEST_TIMEOUT_MS);
    await drain();
  }
  checkDeadlines(context);
  if (!calls.some((call) => call.operation === "dispose") && provider.liveOn(0) === 0) {
    const probe = issue("open", "probe", () => host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "probe" }));
    await drain();
    if (probe.settled?.error instanceof Error && "code" in probe.settled.error && probe.settled.error.code === "agent_host_capacity_exceeded") {
      record("capacity-leaked-after-settlement");
    }
  }
  for (const cleanup of cleanups.splice(0)) retry(cleanup);
  await drain();
  const disposed = [false, false, false];
  for (let round = 0; round < 4 && disposed.includes(false); round += 1) {
    if (round > 0) {
      for (const cleanup of cleanups.splice(0)) retry(cleanup);
      for (const on of [0, 1]) for (const [sessionId, handle] of handles[on]!) issue("close", sessionId, () => handle.close(), on);
    }
    const disposals = [0, 1, 2].map((on) => disposed[on] ? null : issue("dispose", "host", () => hosts[on]!.dispose(), on));
    await drain();
    if (round === 0 && disposals.some((disposal) => disposal !== null && disposal.settled === undefined)) record("disposal-stalled");
    disposals.forEach((disposal, on) => { if (disposal?.settled?.ok === true) disposed[on] = true; });
  }
  check();
  checkSettlement(context, disposed);
  checkReleased(context);
  checkRecovery(context);
  for (const [sessionId, token] of provider.tokens) {
    const owner = provider.tokenHosts.get(token)!;
    const raced = calls.some((other) => other.host === 1 && other.subject === sessionId);
    if (provider.lostAcks.has(token) && disposed[owner] && !raced && !handles[owner]!.has(sessionId)) record("uncertain-write-unreconciled");
  }
  for (const stream of streams) void stream.return?.(undefined)?.catch(() => undefined);
  await drain();
  watching.abort();
  const outcomes = calls.map((call) => `${call.operation}${["", "@b", "@c"][call.host]}(${call.subject}) ${call.settled === undefined ? "pending"
    : call.settled.ok ? "ok" : String((call.settled.error as { code?: string; message?: string } | undefined)?.code ?? (call.settled.error as Error)?.message)}`);
  return { violations, trace, outcomes };
}

test("seeded orderings of two hosts' sessions, turns, streams, reads, logins and disposal keep every host invariant", { timeout: 900_000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const census = new Map<string, number[]>();
  for (let seed = ONLY ?? 1; seed <= (ONLY ?? SEEDS); seed += 1) {
    const { violations, trace, outcomes } = await runSeed(seed, (milliseconds) => t.mock.timers.tick(milliseconds));
    if (ONLY !== undefined || process.env.DEBUG_SEED === String(seed)) t.diagnostic(outcomes.join("\n"));
    for (const violation of violations) {
      census.set(violation, [...(census.get(violation) ?? []), seed]);
      if (census.get(violation)!.length === 1) t.diagnostic(`seed ${seed}: ${violation}\n  ${trace.join(" | ")}`);
    }
  }
  const summary = [...census].sort(([left], [right]) => left.localeCompare(right))
    .map(([violation, seeds]) => `${seeds.length} seeds  ${violation}  (first ${seeds[0]})`);
  assert.deepEqual(summary, [], `Invariant census over ${SEEDS} seeds:\n${summary.join("\n")}`);
});
