// ------------------------------------------------------------------------------------------------
//                cleanupLifecycle.test.ts - Reentered cleanup and its inputs, the close's deadline, detached and late operation output, and the registry's outcomes - Dependencies: harness, fakeProvider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import {
  AgentProviderRegistryError,
  DEFAULT_AGENT_SESSION_INTERACTION_LIMITS,
  agentCleanupOwed,
  createAgentEventOutput,
  createAgentProviderRegistry,
  type AgentProviderDriver,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { createHarness, deferred, makeBinding } from "./fixtures/hostBindings/harness.js";
import { scenario as interactionScenario } from "./fixtures/sessionInteractions.js";

const operation = {
  invocation: { invocationId: parseAgentOperationInvocationId("cleanup-lifecycle"), operationId: parseAgentOperationId("fake.session.reset"),
    expectedRevision: 1, values: [] },
  observationTurnId: parseAgentTurnId("cleanup-lifecycle-observer"),
};

/** Lets the runtime's validated ports reach the provider (`setImmediate` is not mocked). */
async function turns(count = 6): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

const ownedDriver = (fake: ReturnType<typeof createFakeAgentProvider>, dispose: () => unknown): AgentProviderDriver => ({
  ...fake.driver, async materialize(definition) { return { ...await fake.driver.materialize(definition), dispose: dispose as never }; },
});

test("a close reentered from the stop's abort listener joins the attempt under way: one provider close", async () => {
  const release = deferred<void>();
  let calls = 0;
  let signal: AbortSignal | undefined;
  const harness = await createHarness({ transformSession(session) {
    if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
    const operations = session.operations;
    return { ...session, async close() {
      calls += 1;
      await release.promise;
      return agentCleanupOwed([`provider close ${calls}`]);
    }, operations: { ...operations, listOperations(input = {}) {
      signal = input.signal;
      return new Promise((resolve) => input.signal?.addEventListener("abort", () => resolve(operations.listOperations()), { once: true }));
    } } };
  } });
  try {
    const session = await harness.open("create");
    assert.equal(session.operations.kind, "supported");
    // The operation's catalog read carries the session's own signal.
    void Promise.resolve(session.operations.invokeOperation(operation)).catch(() => undefined);
    await turns();
    let reentered: Promise<unknown> | undefined;
    signal!.addEventListener("abort", () => { reentered = Promise.resolve(session.close({ reason: "idle" })); }, { once: true });
    const closing = Promise.resolve(session.close({ reason: "idle" }));
    release.resolve();
    assert.deepEqual(await Promise.all([closing, reentered]), [agentCleanupOwed(["provider close 1"]), agentCleanupOwed(["provider close 1"])]);
    assert.equal(calls, 1);
  } finally { release.resolve(); await harness.registry.dispose(); }
});

test("a registry or instance disposal reentered from an instance port's abort listener joins the attempt under way: one provider dispose", async () => {
  const release = deferred<void>();
  const fake = createFakeAgentProvider();
  let calls = 0;
  let signal: AbortSignal | undefined;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    return { ...await fake.driver.materialize(definition), authenticationState: { read(input = {}) {
      signal = input.signal;
      return new Promise<never>(() => {});
    } }, async dispose() {
      calls += 1;
      await release.promise;
      return calls === 1 ? agentCleanupOwed(["still stopping"]) : undefined;
    } };
  } };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  void Promise.resolve(registry.requireInstance(fake.definition.instanceId).authenticationState!.read()).catch(() => undefined);
  await turns();
  let reentered: Promise<unknown> | undefined;
  let instanceReentered: Promise<unknown> | undefined;
  const instance = registry.requireInstance(fake.definition.instanceId);
  signal!.addEventListener("abort", () => {
    reentered = registry.dispose();
    instanceReentered = Promise.resolve(instance.dispose());
  }, { once: true });
  const disposal = registry.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  release.resolve();
  const owed = agentCleanupOwed([`${fake.definition.instanceId}: still stopping`]);
  assert.deepEqual(await Promise.all([disposal, reentered, instanceReentered]), [owed, owed, agentCleanupOwed(["still stopping"])]);
  assert.equal(calls, 1);
  assert.equal(await registry.dispose(), undefined);
});

test("a validated close returns at the cleanup deadline while the application holds its host binding release", async (t) => {
  const held = deferred<void>();
  const entered = deferred<void>();
  const host = makeBinding({ async release() { entered.resolve(); await held.promise; } });
  const harness = await createHarness();
  const session = await harness.open("create", host.binding);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const closing = Promise.resolve(session.close({ reason: "idle" }));
    await entered.promise;
    t.mock.timers.tick(DEFAULT_AGENT_SESSION_INTERACTION_LIMITS.cleanupTimeoutMs);
    await turns(2);
    assert.deepEqual(await Promise.race([closing, Promise.resolve("still held")]), agentCleanupOwed(["session close: host binding release"]));
    held.resolve();
    assert.equal(await session.close({ reason: "idle" }), undefined);
    assert.equal(host.releaseCount(), 1);
  } finally {
    held.resolve();
    t.mock.timers.reset();
    await harness.registry.dispose();
  }
});

test("an operation whose output the close detached ends as the session closed, never as the application's failure", async () => {
  const entered = deferred<void>();
  const accept = deferred<void>();
  const harness = await createHarness({ transformSession(session, context) {
    if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
    return { ...session, operations: { ...session.operations, async invokeOperation(input) {
      input.onProviderExecutionStarted?.();
      await input.onOutput?.(createAgentEventOutput({ protocolVersion: 14, sessionId: context.sessionId, turnId: input.observationTurnId,
        occurredAt: "2026-11-26T00:00:00.000Z", type: "runtime.warning", payload: { code: "held_observation", message: "Held." } }));
      return { invocationId: input.invocation.invocationId, status: "completed" as const };
    } } };
  } });
  try {
    const session = await harness.open("create");
    assert.equal(session.operations.kind, "supported");
    const outcome = Promise.resolve(session.operations.invokeOperation({ ...operation, async onOutput() { entered.resolve(); await accept.promise; } }))
      .then(() => "fulfilled", (error: unknown) => error);
    await entered.promise;
    await session.close({ reason: "idle" });
    const error = await outcome;
    assert.ok(error instanceof DOMException && error.name === "AbortError", String(error));
  } finally { accept.resolve(); await harness.registry.dispose(); }
});

test("an entered operation whose next output arrives just after the close began ends as the session closed, its output refused", async () => {
  const entered = deferred<void>();
  const output = deferred<void>();
  const closeReached = deferred<void>();
  let refusal: unknown;
  let delivered = 0;
  const harness = await createHarness({ transformSession(session, context) {
    if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
    return { ...session, close(input) { closeReached.resolve(); return session.close(input); },
      operations: { ...session.operations, async invokeOperation(input) {
        input.onProviderExecutionStarted?.();
        entered.resolve();
        await output.promise;
        try {
          await input.onOutput?.(createAgentEventOutput({ protocolVersion: 14, sessionId: context.sessionId, turnId: input.observationTurnId,
            occurredAt: "2026-11-26T00:00:00.000Z", type: "runtime.warning", payload: { code: "late_output", message: "Late." } }));
        } catch (error) { refusal = error; throw error; }
        return { invocationId: input.invocation.invocationId, status: "completed" as const };
      } } };
  } });
  try {
    const session = await harness.open("create");
    assert.equal(session.operations.kind, "supported");
    const outcome = Promise.resolve(session.operations.invokeOperation({ ...operation, onOutput() { delivered += 1; } }))
      .then(() => "fulfilled", (error: unknown) => error);
    await entered.promise;
    const closing = Promise.resolve(session.close({ reason: "shutdown" }));
    await closeReached.promise;
    output.resolve();
    const error = await outcome;
    await closing;
    assert.deepEqual({ application: error instanceof DOMException ? error.name : String(error), delivered,
      provider: (refusal as { code?: string } | undefined)?.code }, { application: "AbortError", delivered: 0, provider: "session_closed" });
  } finally { output.resolve(); await harness.registry.dispose(); }
});

test("a reentered interaction close can abort its own wait while the first close keeps ownership", async () => {
  const signalled = deferred<AbortSignal>();
  const reasons: (string | undefined)[] = [];
  const fixture = await interactionScenario({ openingOffer: false, transformSession(session) {
    if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
    const operations = session.operations;
    return { ...session,
      close(input) {
        reasons.push(input.reason);
        input.signal?.throwIfAborted();
        return session.close(input);
      },
      operations: { ...operations, listOperations({ signal } = {}) {
        signalled.resolve(signal!);
        return new Promise((resolve) => signal!.addEventListener("abort", () => resolve(operations.listOperations()), { once: true }));
      } } };
  } });
  try {
    const session = await fixture.open("create", undefined, { interactions: { onRequest() {} } });
    assert.equal(session.operations.kind, "supported");
    void Promise.resolve(session.operations.invokeOperation(operation)).catch(() => undefined);
    const signal = await signalled.promise;
    let nested: Promise<unknown> | undefined;
    const cancellation = new Error("The nested caller canceled its own close.");
    signal.addEventListener("abort", () => {
      const own = new AbortController();
      nested = Promise.resolve(session.close({ reason: "idle", signal: own.signal })).then(() => "joined", (error: unknown) => error);
      own.abort(cancellation);
    }, { once: true });
    const first = await Promise.resolve(session.close({ reason: "shutdown" })).then(() => "complete", (error: unknown) => error);
    assert.deepEqual({ first, nested: await nested, reasons }, { first: "complete", nested: cancellation, reasons: ["shutdown"] });
  } finally { await fixture.registry.dispose(); }
});

test("a registry disposal reports one instance's owed work beside another's failure, and retries both", async () => {
  const first = createFakeAgentProvider({ providerKey: "cleanup-failing", instanceId: "cleanup-failing" });
  const second = createFakeAgentProvider({ providerKey: "cleanup-owing", instanceId: "cleanup-owing" });
  let failures = 0;
  let owings = 0;
  const registry = await createAgentProviderRegistry({
    drivers: [ownedDriver(first, () => { if (++failures === 1) throw new Error("A stop failed."); }),
      ownedDriver(second, () => ++owings === 1 ? agentCleanupOwed(["still running"]) : undefined)],
    definitions: [first.definition, second.definition],
  });
  const error = await registry.dispose().then(() => undefined, (cause: unknown) => cause);
  assert.ok(error instanceof AgentProviderRegistryError);
  assert.deepEqual({ failed: error.cleanupFailureInstanceIds, owed: error.cleanupOutcome, retry: typeof error.retryCleanup },
    { failed: ["cleanup-failing"], owed: agentCleanupOwed(["cleanup-owing: still running"]), retry: "function" });
  assert.equal(await error.retryCleanup!(), undefined);
  assert.deepEqual([failures, owings], [2, 2]);
});

test("one instance's 64 owed entries leave the next instance's outcome in the registry's", async () => {
  const many = createFakeAgentProvider({ providerKey: "cleanup-many", instanceId: "cleanup-many" });
  const last = createFakeAgentProvider({ providerKey: "cleanup-last", instanceId: "cleanup-last" });
  const pieces = Array.from({ length: 64 }, (_, index) => `piece ${index}`);
  let manyCalls = 0;
  let lastCalls = 0;
  const registry = await createAgentProviderRegistry({
    drivers: [ownedDriver(many, () => ++manyCalls === 1 ? agentCleanupOwed(pieces) : undefined),
      ownedDriver(last, () => ++lastCalls === 1 ? agentCleanupOwed(["still running"]) : undefined)],
    definitions: [many.definition, last.definition],
  });
  const outcome = await registry.dispose();
  assert.deepEqual(outcome?.owed, [...pieces.map((piece) => `cleanup-many: ${piece}`), "cleanup-last: still running"]);
  assert.equal(await registry.dispose(), undefined);
});

test("a failed registry creation returns a retry that drives the earlier instances' owed disposal again", async () => {
  const started = createFakeAgentProvider({ providerKey: "cleanup-started", instanceId: "cleanup-started" });
  const unavailable = createFakeAgentProvider({ providerKey: "cleanup-unavailable", instanceId: "cleanup-unavailable" });
  let stops = 0;
  const error = await createAgentProviderRegistry({
    drivers: [ownedDriver(started, () => ++stops === 1 ? agentCleanupOwed(["retry the stop"]) : undefined),
      { ...unavailable.driver, materialize() { throw new Error("The provider is unavailable."); } }],
    definitions: [started.definition, unavailable.definition],
  }).then(() => undefined, (cause: unknown) => cause);
  assert.ok(error instanceof AgentProviderRegistryError);
  assert.deepEqual({ unfinished: error.cleanupFailureInstanceIds, owed: error.cleanupOutcome },
    { unfinished: ["cleanup-started"], owed: agentCleanupOwed(["cleanup-started: retry the stop"]) });
  assert.equal(await error.retryCleanup!(), undefined);
  assert.equal(stops, 2);
});
