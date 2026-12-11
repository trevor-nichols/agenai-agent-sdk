// ------------------------------------------------------------------------------------------------
//                sessionCloseReason.test.ts - The reason a session's stop gives its signals, known by identity - Dependencies: fake provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentTurnId } from "@agen-ai/agent-protocol";
import { createAgentEventOutput, isAgentRuntimeSessionCloseReason } from "../src/index.js";
import { deferred } from "./fixtures/hostBindings/harness.js";
import { invoke, openRoute, ROUTES, sessionInput, untilAborted } from "./fixtures/lateOperationOutput.js";

const closed = { name: "AbortError", message: "The provider session was closed." };
const describe = (reason: unknown) => ({ marked: isAgentRuntimeSessionCloseReason(reason), domException: reason instanceof DOMException,
  name: (reason as Error | undefined)?.name, message: (reason as Error | undefined)?.message });

for (const route of ROUTES) {
  test(`${route}: a close aborts an operation's signal with the runtime's close reason before the provider's close runs`, async () => {
    const entered = deferred<AbortSignal>();
    let atNativeClose: unknown;
    let signal: AbortSignal | undefined;
    const opened = await openRoute(route, async (input) => {
      input.onProviderExecutionStarted?.();
      entered.resolve(input.signal!);
      await untilAborted(input.signal);
      return { invocationId: input.invocation.invocationId, status: "accepted" as const };
    }, { onClose() { atNativeClose = signal?.aborted ? describe(signal.reason) : "not aborted"; } });
    const session = await opened.adapter.createSession(sessionInput("close-reason-operation"));
    try {
      const operation = invoke(session);
      signal = await entered.promise;
      assert.equal(await session.close({ reason: "shutdown" }), undefined);
      await operation;
      const expected = { marked: true, domException: true, ...closed };
      assert.deepEqual({ atNativeClose, reason: describe(signal.reason) }, { atNativeClose: expected, reason: expected });
    } finally { await opened.dispose(); }
  });

  test(`${route}: a caller's own abort is never the close reason, even an identical AbortError, nor is a copy or carrier of one`, async () => {
    const seen = deferred<unknown>();
    const entered = deferred<void>();
    const opened = await openRoute(route, async (input) => {
      input.onProviderExecutionStarted?.();
      entered.resolve();
      await untilAborted(input.signal);
      seen.resolve(input.signal?.reason);
      return { invocationId: input.invocation.invocationId, status: "accepted" as const };
    });
    const session = await opened.adapter.createSession(sessionInput("close-reason-caller"));
    try {
      const caller = new AbortController();
      const lookalike = new DOMException(closed.message, closed.name);
      const operation = invoke(session, { signal: caller.signal });
      await entered.promise;
      caller.abort(lookalike);
      assert.equal(await operation, "accepted");
      assert.equal(await seen.promise, lookalike);
      assert.equal(isAgentRuntimeSessionCloseReason(lookalike), false);
    } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
    // A real close reason, from a second session: only that object is recognised.
    const reason = deferred<unknown>();
    const running = deferred<void>();
    const second = await openRoute(route, async (input) => {
      input.onProviderExecutionStarted?.();
      running.resolve();
      await untilAborted(input.signal);
      reason.resolve(input.signal?.reason);
      return { invocationId: input.invocation.invocationId, status: "accepted" as const };
    });
    const other = await second.adapter.createSession(sessionInput("close-reason-original"));
    try {
      const operation = invoke(other);
      await running.promise;
      await other.close({ reason: "idle" });
      await operation;
      const original = await reason.promise as DOMException;
      assert.equal(isAgentRuntimeSessionCloseReason(original), true);
      const copies = [new DOMException(original.message, original.name), new Error("carried", { cause: original }),
        new AggregateError([original]), Object.assign(Object.create(DOMException.prototype) as object, original), original.message, undefined, null];
      assert.deepEqual(copies.map(isAgentRuntimeSessionCloseReason), copies.map(() => false));
    } finally { await second.dispose(); }
  });

  for (const interactions of [false, true]) {
    test(`${route}: a close stops a running turn with the runtime's close reason${interactions ? " through its interaction owner" : ""}`, async () => {
      const turnSignal = deferred<AbortSignal>();
      const opened = await openRoute(route, async () => { throw new Error("No operation runs."); }, {
        interactions,
        startTurn(input, context) {
          turnSignal.resolve(input.signal!);
          return { turnId: input.turnId, async resolveRequest() { throw new Error("No request was opened."); },
            outputs: (async function* () {
              yield createAgentEventOutput({ protocolVersion: 14, sessionId: context.sessionId, turnId: input.turnId,
                occurredAt: "2026-11-28T00:00:00.000Z", type: "turn.started", payload: {} });
              await untilAborted(input.signal);
              throw input.signal?.reason;
            })() };
        },
      });
      const session = await opened.adapter.createSession(sessionInput("close-reason-turn", interactions ? { interactions: { onRequest() {} } } : {}));
      try {
        const execution = session.startTurn({ turnId: parseAgentTurnId("close-reason-turn"), interactionMode: "default",
          parts: [{ type: "text", text: "Wait for the close." }] });
        const iterator = execution.outputs[Symbol.asyncIterator]();
        assert.equal((await iterator.next()).done, false);
        const pending = iterator.next().then(() => undefined, (error: unknown) => error);
        assert.equal(await session.close({ reason: "idle" }), undefined);
        await pending;
        assert.deepEqual(describe((await turnSignal.promise).reason), { marked: true, domException: true, name: "AbortError",
          message: interactions ? "The session interaction owner was stopped." : closed.message });
      } finally { await opened.dispose(); }
    });
  }
}
