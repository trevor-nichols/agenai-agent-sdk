// ------------------------------------------------------------------------------------------------
//                readinessDisposal.test.ts - Caller abort and disposal of a native readiness read
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { finishDisposal, observe, setup, testOptions, waitForNativeAbort, within } from "./support/instrumentedProviders.js";

test("caller abort reaches the native readiness read and disposal joins its cleanup", testOptions, async () => {
  const caller = new AbortController();
  const fixtureCleanup = new AbortController();
  const entered = Promise.withResolvers<void>();
  const abortObserved = Promise.withResolvers<unknown>();
  const releaseCleanup = Promise.withResolvers<void>();
  const reason = new DOMException("Cancel the authentication read.", "AbortError");
  const nativeEffects: string[] = [];
  const { host, instanceId } = await setup({
    modify(instance) {
      assert.equal(instance.authenticationState, undefined);
      return {
        ...instance,
        async checkReadiness({ signal } = {}) {
          assert.ok(signal);
          entered.resolve();
          if (await waitForNativeAbort(signal, fixtureCleanup.signal)) abortObserved.resolve(signal.reason);
          await releaseCleanup.promise;
          nativeEffects.push("read cleanup finished");
          signal.throwIfAborted();
          return instance.checkReadiness();
        },
        async dispose() {
          nativeEffects.push("instance dispose started");
          await instance.dispose();
        },
      };
    },
  });

  const read = observe(host.getAuthentication(instanceId, caller.signal));
  try {
    await within(entered.promise, 1_000, "The authentication read did not reach native readiness.");
    caller.abort(reason);
    const canceledRead = await within(read.result, 1_000, "Caller abort waited for native read cleanup.");
    assert.equal(canceledRead.status, "rejected");
    assert.equal(canceledRead.error, reason);
    const nativeReason = await within(abortObserved.promise, 1_000, "The native readiness read missed the caller abort.");
    assert.notEqual(nativeReason, reason, "The provider receives a host-owned abort reason, never the caller's object.");
    assert.equal((nativeReason as { name?: unknown }).name, "AbortError");

    const disposal = observe(host.dispose());
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(disposal.status(), "pending");
    assert.deepEqual(nativeEffects, []);
    releaseCleanup.resolve();
    assert.deepEqual(await within(disposal.result, 1_000, "Disposal did not settle after native read cleanup."), {
      status: "fulfilled", value: undefined,
    });
    assert.deepEqual(nativeEffects, ["read cleanup finished", "instance dispose started"]);
  } finally {
    caller.abort(reason);
    fixtureCleanup.abort();
    releaseCleanup.resolve();
    await read.result;
    await finishDisposal(host);
  }
});

test("disposal is bounded when a native readiness read waits for native instance disposal", (t) => {
  t.skip("D47 requires a native instance read to settle after abort and its own cleanup independently of native dispose; the README gives no host disposal bound for a violating read.");
});
