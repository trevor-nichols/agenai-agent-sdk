// ------------------------------------------------------------------------------------------------
//                closeEndedOperation.test.ts - A provider that passes the session's close on ends its operation as the close did
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentProviderDelegatedOperationError, isAgentRuntimeSessionCloseReason } from "../src/index.js";
import { invoke, openRoute, ROUTES, sessionInput, untilAborted, type OperationInput } from "./fixtures/lateOperationOutput.js";

/** How the provider's operation ends once its signal aborted, given that signal's reason. */
const ENDINGS = {
  "rejects with the close reason itself": (reason: unknown) => reason,
  "rejects with its own error carrying the close reason": (reason: unknown) => new Error("The native operation stopped.", { cause: reason }),
  "rejects with an aggregate holding the close reason": (reason: unknown) => new AggregateError([new Error("teardown"), reason], "Stopped."),
  "rejects with its own error": () => new Error("The harness stopped the operation."),
  "rejects with a copy of the close reason": () => new DOMException("The provider session was closed.", "AbortError"),
} as const;
type Ending = keyof typeof ENDINGS;
const passesTheCloseOn = new Set<Ending>(["rejects with the close reason itself", "rejects with its own error carrying the close reason",
  "rejects with an aggregate holding the close reason"]);

/** The operation's outcome: `close` for exactly the reason the provider's signal aborted with, or the delegated failure's cause. */
function outcome(error: unknown, closeReason: unknown, thrown: unknown): string {
  if (error === closeReason) return "the close";
  if (error instanceof AgentProviderDelegatedOperationError) return error.cause === thrown ? "its failure" : "another delegated failure";
  return `something else: ${String(error)}`;
}

for (const route of ROUTES) for (const [ending, make] of Object.entries(ENDINGS) as [Ending, (reason: unknown) => unknown][]) {
  test(`${route}: a provider whose operation the close stopped and that ${ending} ends as ${passesTheCloseOn.has(ending) ? "the close" : "its own failure"}`, async () => {
    let seen: { reason: unknown; thrown: unknown } | undefined;
    const opened = await openRoute(route, async (input: OperationInput) => {
      input.onProviderExecutionStarted?.();
      await untilAborted(input.signal);
      const thrown = make(input.signal?.reason);
      seen = { reason: input.signal?.reason, thrown };
      throw thrown;
    });
    try {
      const session = await opened.adapter.createSession(sessionInput(`close-ended:${route}:${ending}`));
      const result = invoke(session);
      await Promise.resolve();
      await session.close({ reason: "shutdown" });
      const error = await result;
      assert.ok(seen && isAgentRuntimeSessionCloseReason(seen.reason));
      assert.equal(outcome(error, seen.reason, seen.thrown), passesTheCloseOn.has(ending) ? "the close" : "its failure");
      assert.deepEqual(opened.reports, []);
    } finally { await opened.dispose(); }
  });
}

for (const route of ROUTES)
test(`${route}: a caller's own abort passed back stays the operation's failure, and a close before execution start stays the close`, async () => {
  let thrown: unknown;
  let started = true;
  const opened = await openRoute(route, async (input: OperationInput) => {
    if (started) input.onProviderExecutionStarted?.();
    await untilAborted(input.signal);
    thrown = input.signal?.reason;
    throw thrown;
  });
  try {
    const departing = await opened.adapter.createSession(sessionInput(`close-ended:${route}:caller`));
    const caller = new AbortController();
    const departed = invoke(departing, { signal: caller.signal });
    await Promise.resolve();
    const reason = new Error("The member canceled the operation.");
    caller.abort(reason);
    const failure = await departed;
    assert.ok(failure instanceof AgentProviderDelegatedOperationError && failure.cause === reason);
    await departing.close({ reason: "shutdown" });
    started = false;
    const closing = await opened.adapter.createSession(sessionInput(`close-ended:${route}:unstarted`));
    const unstarted = invoke(closing);
    await Promise.resolve();
    await closing.close({ reason: "shutdown" });
    const closed = await unstarted;
    assert.ok(closed === thrown && isAgentRuntimeSessionCloseReason(closed));
  } finally { await opened.dispose(); }
});
