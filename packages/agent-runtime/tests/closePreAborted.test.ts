// ------------------------------------------------------------------------------------------------
//                closePreAborted.test.ts - A registry close whose caller's signal had already aborted ends its own wait at once
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import type { AgentProviderSession } from "../src/index.js";
import { createHarness, deferred } from "./fixtures/hostBindings/harness.js";
import { grant, includesCause, scenario, supported as interactionSupport } from "./fixtures/sessionInteractions.js";

const paths = ["without interaction handlers", "with interaction handlers"] as const;
type Settled = Readonly<{ returned: unknown }> | Readonly<{ rejected: unknown }> | "pending";

/** A registry session whose provider close is held until `release`, recording each call's reason and shared signal. */
async function heldClose(path: (typeof paths)[number]) {
  const entered = deferred<void>();
  const release = deferred<void>();
  const calls: { reason: unknown; signal: AbortSignal | undefined }[] = [];
  const harness = await createHarness({
    ...(path === "with interaction handlers" ? { transformAdapter: (adapter) => ({ ...adapter,
      createSession: (input) => adapter.createSession(input), sessionInteractions: interactionSupport }) } : {}),
    transformSession: (session) => ({ ...session, async close(input: Parameters<AgentProviderSession["close"]>[0]) {
      calls.push({ reason: input.reason, signal: input.signal });
      entered.resolve();
      await release.promise;
      const { signal: _signal, ...close } = input;
      return session.close(close);
    } }),
  });
  const session = await harness.open("create", undefined,
    path === "with interaction handlers" ? { interactions: { onRequest() {} } } : {});
  return { session, calls, entered: entered.promise, release: () => release.resolve(), dispose: () => harness.registry.dispose() };
}

/** The call's settlement after one macrotask: what it returned, what it rejected with, or still pending. */
async function within(call: Promise<unknown>): Promise<Settled> {
  const state: { settled: Settled } = { settled: "pending" };
  void call.then((returned) => { state.settled = { returned }; }, (rejected: unknown) => { state.settled = { rejected }; });
  await setImmediate();
  return state.settled;
}

for (const path of paths) {
  test(`${path}: a pre-aborted close joining a running close rejects at once with its own reason, and the close runs on`, async () => {
    const { session, calls, entered, release, dispose } = await heldClose(path);
    try {
      const first = Promise.resolve(session.close({ reason: "idle", signal: new AbortController().signal }));
      await entered;
      const reason = new Error("The member stopped waiting before it asked.");
      assert.deepEqual(await within(Promise.resolve(session.close({ reason: "shutdown", signal: AbortSignal.abort(reason) }))), { rejected: reason });
      const unnamed = await within(Promise.resolve(session.close({ reason: "replaced", signal: AbortSignal.abort("left") })));
      assert.ok(typeof unnamed === "object" && "rejected" in unnamed && unnamed.rejected instanceof DOMException);
      assert.equal((unnamed.rejected as DOMException).name, "AbortError");
      // Neither joiner reaches the provider or ends the remaining caller's wait, which keeps the shared observation live.
      assert.deepEqual(calls.map(({ reason: called }) => called), ["idle"]);
      assert.equal(calls[0]!.signal?.aborted, false);
      assert.equal(await within(first), "pending");
      release();
      assert.equal(await first, undefined);
    } finally {
      release();
      await dispose();
    }
  });

  test(`${path}: a pre-aborted close with no close under way, or after the close completed, rejects at once and calls nothing`, async () => {
    const { session, calls, release, dispose } = await heldClose(path);
    release();
    try {
      const before = new Error("Canceled before any close.");
      assert.deepEqual(await within(Promise.resolve(session.close({ reason: "idle", signal: AbortSignal.abort(before) }))), { rejected: before });
      assert.equal(calls.length, 0);
      assert.equal(await session.close({ reason: "idle" }), undefined);
      const after = new Error("Canceled after the close completed.");
      assert.deepEqual(await within(Promise.resolve(session.close({ reason: "idle", signal: AbortSignal.abort(after) }))), { rejected: after });
      assert.equal(await session.close({ reason: "idle", signal: new AbortController().signal }), undefined);
      assert.equal(calls.length, 1);
    } finally {
      await dispose();
    }
  });
}

test("a pre-aborted close joining the automatic close an interaction failure began leaves that failure for the close that waits", async () => {
  const failCallback = deferred<void>();
  const accepted = deferred<void>();
  const holdClose = deferred<void>();
  const failure = new Error("The host publication store rejected the answered interaction.");
  const fixture = await scenario({ cleanup: () => { failCallback.resolve(); holdClose.resolve(); },
    transformSession: (session) => ({ ...session, async close(input: Parameters<AgentProviderSession["close"]>[0]) {
      await holdClose.promise;
      return session.close(input);
    } }) });
  try {
    const session = await fixture.open("create", undefined, { interactions: { async onRequest(value) {
      assert.deepEqual(await value.respond({ kind: "decision", choiceId: grant }), { status: "delivered" });
      accepted.resolve();
      await failCallback.promise;
    } } });
    await accepted.promise;
    failCallback.reject(failure);
    await fixture.nativeCloseEntered;
    const reason = new Error("The member stopped waiting before it asked.");
    assert.deepEqual(await within(Promise.resolve(session.close({ reason: "idle", signal: AbortSignal.abort(reason) }))), { rejected: reason });
    const waiting = Promise.resolve(session.close({ reason: "idle" })).then(() => "completed", (error: unknown) => error);
    holdClose.resolve();
    assert.ok(includesCause(await waiting, failure));
    assert.equal(fixture.closes(), 1);
  } finally {
    await fixture.dispose();
  }
});
