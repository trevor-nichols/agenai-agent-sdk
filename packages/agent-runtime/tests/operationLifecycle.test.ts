import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId,
  type AgentOperationTiming } from "@agen-ai/agent-protocol";
import { createAgentEventOutput, type AgentProviderInvokeOperationInput,
  type AgentSessionInteraction } from "../src/index.js";
import { createHarness, deferred, hasContractCode } from "./fixtures/hostBindings/harness.js";
import { turnInput } from "./fixtures/sessionInteractions.js";
import { approve, continuationFixture } from "./fixtures/nativeContinuations.js";

const invocation = { invocationId: parseAgentOperationInvocationId("operation:one"),
  operationId: parseAgentOperationId("fake.session.reset"), expectedRevision: 1, values: [] };
const operationInput = { invocation, observationTurnId: parseAgentTurnId("operation:observation") };

async function fixture(options: {
  timing?: AgentOperationTiming;
  output?: boolean | "retry";
  outputCount?: number;
  catalog?: Promise<void>;
  report?: NonNullable<Parameters<typeof createHarness>[0]>["reportApplicationCallbackFailure"];
} = {}) {
  const entered = deferred<void>();
  const release = deferred<void>();
  let dispatches = 0;
  let nativeClosed = false;
  let signal: AbortSignal | undefined;
  const harness = await createHarness({
    ...(options.report === undefined ? {} : { reportApplicationCallbackFailure: options.report }),
    transformSession(session, context) {
    assert.equal(session.operations.kind, "supported");
    if (session.operations.kind !== "supported") throw new Error("Missing operations.");
    const operations = session.operations;
    return { ...session, async close(input) { nativeClosed = true; await session.close(input); }, operations: {
      ...operations,
      async listOperations(input) {
        await options.catalog;
        const catalog = await operations.listOperations(input);
        return { ...catalog, operations: catalog.operations.map((descriptor) => ({ ...descriptor,
          timing: options.timing ?? descriptor.timing })) };
      },
      async invokeOperation(input: AgentProviderInvokeOperationInput) {
        input.onProviderExecutionStarted?.();
        signal = input.signal;
        dispatches += 1;
        entered.resolve();
        if (options.output) {
          for (let index = 0; index < (options.outputCount ?? 1); index++) {
            await input.onOutput?.(createAgentEventOutput({ protocolVersion: 14,
              sessionId: context.sessionId, turnId: input.observationTurnId, occurredAt: "2026-10-19T00:00:00.000Z",
              ...(options.output === "retry"
                ? { type: "runtime.retrying", payload: { owner: "provider", attempt: 1, maxAttempts: 3, delayMs: 1250,
                    error: { category: "overloaded", code: "busy", message: "Provider busy.", recovery: { kind: "retry" } } } }
                : { type: "runtime.warning", payload: { code: "operation_observation", message: `Observation ${index + 1}.` } }) }));
          }
        } else await release.promise;
        return { invocationId: input.invocation.invocationId, status: "completed" as const };
      },
    } };
  } });
  const session = await harness.open("create");
  assert.equal(session.operations.kind, "supported");
  if (session.operations.kind !== "supported") throw new Error("Missing operations.");
  return { session, operations: session.operations, entered: entered.promise, release: () => release.resolve(),
    dispatches: () => dispatches, nativeClosed: () => nativeClosed, signal: () => signal,
    async dispose() { release.resolve(); await session.close({ reason: "idle" }); await harness.registry.dispose(); } };
}

test("an idle operation excludes caller turns and other operations until completion, then replays once", async () => {
  const f = await fixture();
  try {
    const pending = f.operations.invokeOperation(operationInput);
    await f.entered;
    assert.throws(() => f.session.startTurn(turnInput), hasContractCode("concurrent_turn"));
    await assert.rejects(Promise.resolve(f.operations.invokeOperation({ ...operationInput,
      invocation: { ...invocation, invocationId: parseAgentOperationInvocationId("operation:two") } })), hasContractCode("concurrent_turn"));
    f.release();
    const result = await pending;
    const turn = f.session.startTurn(turnInput);
    assert.deepEqual(await f.operations.invokeOperation(operationInput), result, "Settled replay must not reserve new execution.");
    assert.equal(f.dispatches(), 1);
    await assert.rejects(Promise.resolve(f.operations.invokeOperation({ ...operationInput,
      invocation: { ...invocation, expectedRevision: 2 } })), hasContractCode("input_operation_mismatch"));
    assert.equal(turn.turnId, turnInput.turnId);
  } finally { await f.dispose(); }
});

test("a reserved caller turn excludes idle operations before native dispatch", async () => {
  const f = await fixture();
  try {
    f.session.startTurn(turnInput);
    const pending = Promise.resolve(f.operations.invokeOperation(operationInput));
    f.release();
    await assert.rejects(pending, hasContractCode("concurrent_turn"));
    assert.equal(f.dispatches(), 0);
  } finally { await f.dispose(); }
});

test("active-turn operations retain their existing timing behavior", async () => {
  const f = await fixture({ timing: "active_turn" });
  try {
    f.session.startTurn(turnInput);
    f.release();
    assert.equal((await f.operations.invokeOperation(operationInput)).status, "completed");
    assert.equal(f.dispatches(), 1);
  } finally { await f.dispose(); }
});

test('session operation retries preserve provider ownership and await output acceptance', async () => {
  const f = await fixture({ output: 'retry' });
  const accepted = deferred<void>();
  const observed = deferred<void>();
  let settled = false;
  try {
    const pending = Promise.resolve(f.operations.invokeOperation({ ...operationInput, async onOutput(output) {
      assert.ok(output.kind === 'event' && output.event.type === 'runtime.retrying');
      assert.equal(output.event.turnId, operationInput.observationTurnId);
      assert.equal(output.event.payload.owner, 'provider');
      assert.equal(output.event.payload.attempt, 1);
      observed.resolve(); await accepted.promise;
    } })).then((result) => { settled = true; return result; });
    await observed.promise;
    assert.equal(settled, false);
    assert.equal(f.dispatches(), 1);
    accepted.resolve();
    assert.equal((await pending).status, 'completed');
  } finally { accepted.resolve(); await f.dispose(); }
});

test("an aborted caller leaves the opted-in output wait and can still observe the native receipt", async () => {
  const reports: string[] = [];
  const f = await fixture({ output: true, report: (field) => reports.push(field) });
  const caller = new AbortController();
  const entered = deferred<void>();
  const callback = deferred<void>();
  const pending = Promise.resolve(f.operations.invokeOperation({
    ...operationInput,
    signal: caller.signal,
    async onOutput() {
      entered.resolve();
      await callback.promise;
    },
  }));
  try {
    await entered.promise;
    caller.abort();
    assert.deepEqual(await Promise.race([pending, setImmediate("still waiting")]), {
      status: "completed", invocationId: invocation.invocationId,
    });
    assert.deepEqual(reports, []);
    callback.reject(new Error("Late fake observer failure."));
    await setImmediate();
    assert.deepEqual(reports, ["onOutput"]);
  } finally {
    callback.resolve();
    await pending.catch(() => {});
    await f.dispose();
  }
});

test("every failed output observer is reported and subsequent output still reaches the application", async () => {
  const reports: string[] = [];
  const messages: string[] = [];
  const f = await fixture({ output: true, outputCount: 3, report: (field) => reports.push(field) });
  try {
    const result = await f.operations.invokeOperation({
      ...operationInput,
      onOutput(output) {
        assert.ok(output.kind === "event" && output.event.type === "runtime.warning");
        messages.push(output.event.payload.message);
        if (messages.length === 1) throw new Error("Fake synchronous observer failure.");
        if (messages.length === 3) return Promise.reject(new Error("Fake asynchronous observer failure."));
      },
    });
    assert.deepEqual(result, { invocationId: invocation.invocationId, status: "completed" });
    assert.deepEqual(messages, ["Observation 1.", "Observation 2.", "Observation 3."]);
    assert.deepEqual(reports, ["onOutput", "onOutput"]);
  } finally { await f.dispose(); }
});

test("close quiesces native producers before joining the operation", async () => {
  const f = await fixture();
  let closed = false;
  try {
    const pending = f.operations.invokeOperation(operationInput);
    await f.entered;
    const closing = Promise.resolve(f.session.close({ reason: "idle" })).then(() => { closed = true; });
    await setImmediate();
    assert.equal(f.nativeClosed(), true, "Quiescence must begin before the operation join.");
    assert.equal(closed, false, "Close must retain the entered operation.");
    assert.equal(f.signal()?.aborted, true);
    f.release();
    await pending; await closing;
    assert.equal(closed, true);
  } finally { await f.dispose(); }
});

test("close joins the provider's operation, never the application's own paused output acceptance, and the operation ends as the session closed", async () => {
  const f = await fixture({ output: true });
  const accept = deferred<void>();
  let accepted = false;
  try {
    const pending = Promise.resolve(f.operations.invokeOperation({ ...operationInput,
      onOutput: async () => { await accept.promise; accepted = true; } }));
    const outcome = pending.then(() => undefined, (error: unknown) => error);
    await f.entered;
    const closing = Promise.resolve(f.session.close({ reason: "idle" })).then(() => "closed");
    assert.equal(await Promise.race([closing, delay(500, "held")]), "closed");
    assert.deepEqual([f.nativeClosed(), f.signal()?.aborted, accepted], [true, true, false]);
    // The provider awaited the output the close detached and passed on its refusal: the session's close ended the
    // operation, never a failure of the application's own action.
    const error = await outcome;
    assert.ok(error instanceof DOMException);
    assert.equal(error.name, "AbortError");
    assert.equal(error.message, "The provider session was closed.");
    assert.equal(error, f.signal()?.reason);
    accept.resolve();
  } finally { accept.resolve(); await f.dispose(); }
});

test("close during catalog lookup joins preparation and prevents later delegation", async () => {
  const catalog = deferred<void>();
  const f = await fixture({ catalog: catalog.promise });
  try {
    const pending = Promise.resolve(f.operations.invokeOperation(operationInput));
    void pending.catch(() => {});
    let closed = false;
    const closing = Promise.resolve(f.session.close({ reason: "idle" })).then(() => { closed = true; });
    await setImmediate();
    assert.equal(closed, false, "Close must join operation preparation.");
    catalog.resolve(); f.release();
    await assert.rejects(pending);
    await closing;
    assert.equal(f.dispatches(), 0);
  } finally { catalog.resolve(); await f.dispose(); }
});

test("native continuation execution excludes idle operations", async () => {
  const release = deferred<void>();
  const f = await continuationFixture({ afterStarted: release.promise });
  const offered = deferred<AgentSessionInteraction>();
  const started = deferred<void>();
  let reading: Promise<void> | undefined;
  const session = await f.adapter.createSession({ ...f.input,
    interactions: { onRequest(value) { offered.resolve(value); } },
    nativeContinuations: { onExecution({ execution }) {
      reading = (async () => { for await (const output of execution.outputs) {
        if (output.kind === "event" && output.event.type === "turn.started") started.resolve();
      } })();
    } },
  });
  try {
    await (await offered.promise).respond(approve(f.request()));
    await started.promise;
    assert.equal(session.operations.kind, "supported");
    if (session.operations.kind !== "supported") throw new Error("Missing operations.");
    await assert.rejects(Promise.resolve(session.operations.invokeOperation(operationInput)), hasContractCode("concurrent_turn"));
    assert.equal(f.counts().dispatches, 1);
  } finally { release.resolve(); await reading; await session.close({ reason: "idle" }); await f.dispose(); }
});

test("an entered idle operation prevents native continuation dispatch", async () => {
  const release = deferred<void>(); const entered = deferred<void>();
  const f = await continuationFixture({ transformSession(session) {
    assert.equal(session.operations.kind, "supported");
    if (session.operations.kind !== "supported") throw new Error("Missing operations.");
    return { ...session, operations: { ...session.operations, async invokeOperation(input) {
      input.onProviderExecutionStarted?.(); entered.resolve(); await release.promise;
      return { invocationId: input.invocation.invocationId, status: "completed" };
    } } };
  } });
  const offered = deferred<AgentSessionInteraction>();
  const session = await f.adapter.createSession({ ...f.input,
    interactions: { onRequest(value) { offered.resolve(value); } },
    nativeContinuations: { async onExecution({ execution }) { for await (const output of execution.outputs) assert.ok(output); } },
  });
  try {
    assert.equal(session.operations.kind, "supported");
    if (session.operations.kind !== "supported") throw new Error("Missing operations.");
    const pending = session.operations.invokeOperation(operationInput);
    await entered.promise;
    await assert.rejects((await offered.promise).respond(approve(f.request())), hasContractCode("concurrent_turn"));
    assert.equal(f.counts().dispatches, 0);
    release.resolve();
    assert.equal((await pending).status, "completed");
  } finally { release.resolve(); await session.close({ reason: "idle" }); await f.dispose(); }
});
