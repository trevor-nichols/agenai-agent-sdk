// ------------------------------------------------------------------------------------------------
//                staleCleanupOwners.test.ts - A turn's cleanup owner retried after a later turn started
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { AgentProviderDriver, AgentProviderOutput, AgentProviderSession } from "@agen-ai/agent-runtime";
import type { FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, type AgentHostSession } from "../src/index.js";
import { approveOnce, cwd, fakeHost, settle } from "./fixtures.js";

/**
 * The fake whose first turn throws after its first output, whose closes fail or wait by number, and whose later cancels
 * can wait for a close.
 */
function scriptedDriver(fake: FakeAgentProvider, script: Readonly<{ closeFails: (attempt: number) => boolean; holdCancels?: boolean;
  closeHeld?: (attempt: number) => Promise<void> | undefined }>) {
  const counts = { closes: 0, turns: 0, cancels: 0 };
  const awaitingClose = new Set<() => void>();
  const wrap = (session: AgentProviderSession): AgentProviderSession => ({ ...session,
    startTurn(input) {
      counts.turns += 1;
      const execution = session.startTurn(input);
      if (counts.turns > 1) {
        return { ...execution, async resolveRequest(resolveInput) {
          if (resolveInput.resolution.disposition !== "canceled" || script.holdCancels !== true) return execution.resolveRequest(resolveInput);
          counts.cancels += 1;
          await new Promise<void>((resolve) => awaitingClose.add(resolve));
          return { status: "rejected", requestState: "unavailable", error: { category: "provider", code: "fake_closed", message: "Closed.", recovery: { kind: "none" } } };
        } };
      }
      return { ...execution, outputs: (async function* (): AsyncGenerator<AgentProviderOutput> {
        for await (const output of execution.outputs) {
          yield output;
          throw new Error("The harness turn failed.");
        }
      })() };
    },
    async close(input) {
      const attempt = counts.closes += 1;
      await script.closeHeld?.(attempt);
      if (script.closeFails(attempt)) throw new Error("The native close left the session live.");
      await session.close(input);
      for (const release of [...awaitingClose]) release();
      awaitingClose.clear();
    },
  });
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const { adapter } = instance;
    if (adapter.resumption.kind !== "supported") throw new Error("The fake resumes sessions.");
    const { resumption } = adapter;
    return { ...instance, adapter: { ...adapter,
      createSession: async (input) => wrap(await adapter.createSession(input)),
      resumption: { kind: "supported", resumeSession: async (input) => wrap(await resumption.resumeSession(input)) } } };
  } };
  return { driver, counts };
}

/**
 * A first turn that breaks and whose two error closes (the runtime's and the host's) fail: its rejection and the next
 * run's rejection each own the cleanup. Retrying the first parks the handle, which leaves the second owner stale.
 */
async function staleOwner(session: AgentHostSession) {
  const thrown = await session.run("Break.").then(() => null, (error: unknown) => error);
  const refused = await session.run("Refused while cleanup remains.").then(() => null, (error: unknown) => error);
  assert.ok(thrown instanceof AgentHostCleanupError && refused instanceof AgentHostCleanupError && refused !== thrown);
  await thrown.retryCleanup();
  return refused;
}

async function within(work: Promise<unknown>, ms: number): Promise<"fulfilled" | "rejected" | "stalled"> {
  const timer = new AbortController();
  try {
    return await Promise.race([work.then(() => "fulfilled" as const, () => "rejected" as const), delay(ms, "stalled" as const, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

test("a cleanup owner retried while a later turn runs leaves that turn running", async () => {
  let scripted!: ReturnType<typeof scriptedDriver>;
  const { host, instanceId } = await fakeHost({ driver: (fake) => (scripted = scriptedDriver(fake, { closeFails: (attempt) => attempt <= 2 })).driver });
  const session = await host.openSession({ instanceId, cwd });
  const owner = await staleOwner(session);
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const second = session.run("Run again.", { onRequest: approveOnce, onEvent: async (event) => {
    if (event.type !== "turn.started") return;
    started.resolve();
    await proceed.promise;
  } });
  await started.promise;
  const closes = scripted.counts.closes;
  const retried = owner.retryCleanup();
  await settle();
  assert.equal(scripted.counts.closes, closes, "the old owner closed the later turn's native session");
  proceed.resolve();
  assert.equal((await second).outcome, "completed");
  await retried;
  await host.dispose();
});

test("a cleanup owner whose failure settled resolves at once when a later turn's own callback awaits it", async () => {
  const { host, instanceId } = await fakeHost({ driver: (fake) => scriptedDriver(fake, { closeFails: (attempt) => attempt <= 2 }).driver });
  const session = await host.openSession({ instanceId, cwd });
  const owner = await staleOwner(session);
  const later = session.run("Run again.", { onRequest: approveOnce, onEvent: async (event) => {
    if (event.type === "turn.started") await owner.retryCleanup();
  } });
  assert.equal(await within(later, 1_000), "fulfilled", "the retry waited behind the turn whose callback awaited it");
  await host.dispose();
});

test("a cleanup owner retried after a failed shutdown close dispatches the next close before joining the turn", async () => {
  let scripted!: ReturnType<typeof scriptedDriver>;
  const { host, instanceId } = await fakeHost({ driver: (fake) => (scripted = scriptedDriver(fake, {
    closeFails: (attempt) => [1, 2, 4, 5].includes(attempt), holdCancels: true })).driver });
  const session = await host.openSession({ instanceId, cwd });
  const owner = await staleOwner(session);
  const second = session.run("Leave the request to the host.", { onRequest: async () => null }).catch(() => undefined);
  for (let tick = 0; tick < 50 && scripted.counts.cancels === 0; tick += 1) await settle();
  assert.equal(scripted.counts.cancels, 1, "the host's cancel reached the harness");
  const closing = session.close();
  closing.catch(() => undefined);
  assert.equal(await within(closing, 1_000), "rejected");
  let outcome = await within(owner.retryCleanup(), 1_000);
  if (outcome === "rejected") outcome = await within(owner.retryCleanup(), 1_000);
  assert.equal(outcome, "fulfilled", "the retry waited behind the turn its close releases");
  await second;
  await host.dispose();
});

test("every owner of one failure observes its one recovery, so a retry queued before it settled never waits behind a later turn", async () => {
  const closing = Promise.withResolvers<void>();
  let scripted!: ReturnType<typeof scriptedDriver>;
  const { host, instanceId } = await fakeHost({ driver: (fake) => (scripted = scriptedDriver(fake, {
    closeFails: (attempt) => attempt <= 2, closeHeld: (attempt) => attempt === 3 ? closing.promise : undefined })).driver });
  const session = await host.openSession({ instanceId, cwd });
  const first = await session.run("Break.").then(() => null, (error: unknown) => error);
  const second = await session.run("Refused while cleanup remains.").then(() => null, (error: unknown) => error);
  assert.ok(first instanceof AgentHostCleanupError && second instanceof AgentHostCleanupError && second !== first);
  const recovering = first.retryCleanup();
  for (let tick = 0; tick < 50 && scripted.counts.closes < 3; tick += 1) await settle();
  assert.equal(scripted.counts.closes, 3, "the first owner's retry reached its native close");
  const later = session.run("Run again.", { onRequest: approveOnce, onEvent: async (event) => {
    if (event.type === "turn.started") await second.retryCleanup();
  } });
  const observing = second.retryCleanup();
  closing.resolve();
  assert.equal(await within(later, 1_000), "fulfilled", "the second owner's retry waited behind the turn whose callback awaited it");
  await Promise.all([recovering, observing]);
  await host.dispose();
});

test("a failure's recovery that fails is forgotten, so the next retry of any of its owners starts a fresh one", async () => {
  const { host, instanceId } = await fakeHost({ driver: (fake) => scriptedDriver(fake, { closeFails: (attempt) => attempt <= 3 }).driver });
  const session = await host.openSession({ instanceId, cwd });
  const first = await session.run("Break.").then(() => null, (error: unknown) => error);
  const second = await session.run("Refused while cleanup remains.").then(() => null, (error: unknown) => error);
  assert.ok(first instanceof AgentHostCleanupError && second instanceof AgentHostCleanupError);
  await assert.rejects(first.retryCleanup());
  await second.retryCleanup();
  assert.equal((await session.run("Run again.", { onRequest: approveOnce })).outcome, "completed");
  await host.dispose();
});
