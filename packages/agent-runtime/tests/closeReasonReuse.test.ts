// ------------------------------------------------------------------------------------------------
//                closeReasonReuse.test.ts - A close reason belongs to the session that issued it - Dependencies: fake provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentEnvironmentId, parseAgentProviderKey, parseAgentTurnId } from "@agen-ai/agent-protocol";
import { createAgentEventOutput, isAgentRuntimeSessionCloseReason, validateAgentEnvironmentObservationPort } from "../src/index.js";
import { callerAbortReason, callerSignalBeside, createAgentRuntimeSessionCloseReason } from "../src/sessionCloseReason.js";
import type { AgentEnvironmentObservationPort } from "../src/environment/types.js";
import { createHarness, deferred } from "./fixtures/hostBindings/harness.js";
import { invoke, openRoute, ROUTES, sessionInput, untilAborted, type Route } from "./fixtures/lateOperationOutput.js";

const message = "The provider session was closed.";
const callerAbort = { marked: false, domException: true, name: "AbortError", message };
const describe = (reason: unknown) => ({ marked: isAgentRuntimeSessionCloseReason(reason), domException: reason instanceof DOMException,
  name: (reason as Error | undefined)?.name, message: (reason as Error | undefined)?.message });

/** The reason one session's close rejected an operation it stopped with, as the application receives it. */
async function issuedByAnotherSession(route: Route): Promise<unknown> {
  const opened = await openRoute(route, async (input) => {
    input.onProviderExecutionStarted?.();
    await untilAborted(input.signal);
    throw input.signal?.reason;
  });
  try {
    const session = await opened.adapter.createSession(sessionInput(`issuing:${route}`));
    const stopped = invoke(session);
    await Promise.resolve();
    await session.close({ reason: "shutdown" });
    const reason = await stopped;
    assert.equal(isAgentRuntimeSessionCloseReason(reason), true);
    return reason;
  } finally { await opened.dispose(); }
}

for (const route of ROUTES) {
  test(`${route}: another session's close reason, reused to abort an operation, is an ordinary application abort there`, async () => {
    const reused = await issuedByAnotherSession(route);
    const seen = deferred<unknown>();
    const waiting = deferred<void>();
    const opened = await openRoute(route, async (input) => {
      input.onProviderExecutionStarted?.();
      waiting.resolve();
      await untilAborted(input.signal);
      seen.resolve(input.signal?.reason);
      return { invocationId: input.invocation.invocationId, status: "accepted" as const };
    });
    try {
      const session = await opened.adapter.createSession(sessionInput(`reusing-operation:${route}`));
      const caller = new AbortController();
      const result = invoke(session, { signal: caller.signal });
      await waiting.promise;
      caller.abort(reused);
      assert.equal(await result, "accepted");
      const reason = await seen.promise;
      assert.notEqual(reason, reused);
      assert.deepEqual(describe(reason), callerAbort);
      await session.close({ reason: "idle" });
    } finally { await opened.dispose(); }
  });

  test(`${route}: another session's close reason, reused to abort a turn, is an ordinary application abort there`, async () => {
    const reused = await issuedByAnotherSession(route);
    const seen = deferred<unknown>();
    const waiting = deferred<void>();
    const opened = await openRoute(route, async () => { throw new Error("No operation runs."); }, {
      startTurn(input, context) {
        return { turnId: input.turnId, async resolveRequest() { throw new Error("No request was opened."); },
          outputs: (async function* () {
            yield createAgentEventOutput({ protocolVersion: 14, sessionId: context.sessionId, turnId: input.turnId,
              occurredAt: "2026-11-28T00:00:00.000Z", type: "turn.started", payload: {} });
            waiting.resolve();
            await untilAborted(input.signal);
            seen.resolve(input.signal?.reason);
            throw input.signal?.reason;
          })() };
      },
    });
    try {
      const session = await opened.adapter.createSession(sessionInput(`reusing-turn:${route}`));
      const caller = new AbortController();
      const iterator = session.startTurn({ turnId: parseAgentTurnId(`reusing-turn:${route}`), interactionMode: "default",
        parts: [{ type: "text", text: "Wait for the caller." }], signal: caller.signal }).outputs[Symbol.asyncIterator]();
      assert.equal((await iterator.next()).done, false);
      const pending = iterator.next().then(() => undefined, (error: unknown) => error);
      await waiting.promise;
      caller.abort(reused);
      const rejection = await pending;
      const reason = await seen.promise;
      assert.notEqual(reason, reused);
      assert.deepEqual(describe(reason), callerAbort);
      assert.equal(rejection, reason);
      await session.close({ reason: "idle" });
    } finally { await opened.dispose(); }
  });
}

test("registry: another session's close reason, reused to abort a request answer, is an ordinary application abort there", async () => {
  const reused = await issuedByAnotherSession("registry");
  const seen = deferred<unknown>();
  const waiting = deferred<void>();
  const harness = await createHarness({ transformSession: (session) => ({ ...session, startTurn(turnInput) {
    const execution = session.startTurn(turnInput);
    return { ...execution, async resolveRequest(requestInput) {
      waiting.resolve();
      await untilAborted(requestInput.signal);
      seen.resolve(requestInput.signal?.reason);
      return { status: "delivered" as const };
    } };
  } }) });
  try {
    const session = await harness.open("create");
    const execution = session.startTurn({ turnId: parseAgentTurnId("reusing-request"), interactionMode: "default",
      parts: [{ type: "text", text: "Ask for approval." }] });
    const iterator = execution.outputs[Symbol.asyncIterator]();
    for (;;) {
      const next = await iterator.next();
      assert.equal(next.done, false);
      if (next.done || next.value.kind !== "event" || next.value.event.type !== "request.opened") continue;
      const { request } = next.value.event.payload;
      assert(request.requestKind === "approval");
      const caller = new AbortController();
      const answer = Promise.resolve(execution.resolveRequest({ signal: caller.signal, resolution: { requestKind: "approval",
        requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId } }));
      await waiting.promise;
      caller.abort(reused);
      assert.deepEqual(await answer, { status: "delivered" });
      break;
    }
    const reason = await seen.promise;
    assert.notEqual(reason, reused);
    assert.deepEqual(describe(reason), callerAbort);
    await session.close({ reason: "idle" });
    await iterator.return?.();
  } finally { await harness.registry.dispose(); }
});

test("another session's close reason, reused to abort an environment read or watch, is an ordinary application abort there", async () => {
  const lifetime = new AbortController();
  const reused = createAgentRuntimeSessionCloseReason(message, new AbortController().signal);
  const environmentId = parseAgentEnvironmentId("environment:reuse");
  const seen: unknown[] = [];
  const entered: Promise<void>[] = [];
  const waiting = () => { const signalled = deferred<void>(); entered.push(signalled.promise); return signalled; };
  const readWaiting = waiting();
  const watchWaiting = waiting();
  const port: AgentEnvironmentObservationPort = {
    kind: "read_and_watch", domains: ["content"],
    async readEnvironment({ signal }) { readWaiting.resolve(); await untilAborted(signal); seen.push(signal.reason); throw signal.reason; },
    async *watchEnvironment({ signal }) { watchWaiting.resolve(); await untilAborted(signal); seen.push(signal.reason); throw signal.reason; },
  };
  const validated = validateAgentEnvironmentObservationPort({ providerKey: parseAgentProviderKey("reuse-test"),
    capability: { kind: "read_and_watch", domains: ["content"] }, signal: lifetime.signal, port });
  assert.equal(validated.kind, "read_and_watch");
  if (validated.kind !== "read_and_watch") return;
  const reading = new AbortController();
  const read = validated.readEnvironment({ signal: reading.signal, environmentId }).then(() => "read", (error: unknown) => error);
  const watching = new AbortController();
  const watch = validated.watchEnvironment({ signal: watching.signal, environmentId })[Symbol.asyncIterator]().next()
    .then(() => "watched", (error: unknown) => error);
  await Promise.all(entered);
  reading.abort(reused);
  watching.abort(reused);
  await Promise.all([read, watch]);
  assert.equal(seen.length, 2);
  for (const reason of seen) {
    assert.notEqual(reason, reused);
    assert.deepEqual(describe(reason), callerAbort);
  }
});

test("a caller's reason keeps its identity unless another session's stop issued it, and the session's own stop wins first", () => {
  const issuer = new AbortController().signal;
  const own = createAgentRuntimeSessionCloseReason(message, issuer);
  const foreign = createAgentRuntimeSessionCloseReason(message, new AbortController().signal);
  const plain = new Error("The member left.");
  for (const reason of [own, plain, "left", undefined, null]) assert.equal(callerAbortReason(reason, issuer), reason);
  assert.deepEqual(describe(callerAbortReason(foreign, issuer)), callerAbort);

  const lifetime = new AbortController();
  const caller = new AbortController();
  const signal = callerSignalBeside(caller.signal, [lifetime.signal], issuer);
  lifetime.abort(own);
  caller.abort(plain);
  assert.equal(signal.reason, own);
  const aborted = new AbortController();
  aborted.abort(foreign);
  assert.deepEqual(describe(callerSignalBeside(aborted.signal, [new AbortController().signal], issuer).reason), callerAbort);
  const live = new AbortController();
  const forwarded = callerSignalBeside(live.signal, [new AbortController().signal], issuer);
  live.abort(plain);
  assert.equal(forwarded.reason, plain);
});
