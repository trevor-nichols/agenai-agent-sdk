// ------------------------------------------------------------------------------------------------
//                callerAbortReasonIsolation.test.ts - Provider readiness cannot alter the caller's abort error
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { finishDisposal, observe, setup, testOptions, within } from "./support/instrumentedProviders.js";

function containsReference(root: unknown, target: object, visited = new Set<object>()): boolean {
  if (root === target) return true;
  if (root === null || (typeof root !== "object" && typeof root !== "function") || visited.has(root)) return false;
  visited.add(root);
  return Reflect.ownKeys(root).some((key) => containsReference(Reflect.get(root, key), target, visited));
}

test("aborting readiness keeps the caller's DOMException and public rejection free of provider additions", testOptions, async () => {
  const caller = new AbortController();
  const entered = Promise.withResolvers<void>();
  const callerReason = new DOMException("The application canceled the account read.", "AbortError");
  const originalProperties = Object.getOwnPropertyDescriptors(callerReason);
  const cause = { note: "Readiness stopped." };
  const callback = () => cause.note;
  let nativeAborted = false;
  const { fake, host, instanceId } = await setup({
    modify(instance) {
      assert.equal(instance.authenticationState, undefined);
      return { ...instance, async checkReadiness({ signal } = {}) {
        assert.ok(signal);
        return await new Promise<never>((_, reject) => {
          const abort = () => {
            nativeAborted = true;
            const reason: unknown = signal.reason;
            if (reason !== null && typeof reason === "object") {
              Reflect.defineProperty(reason, "cause", { value: cause, configurable: true });
              Reflect.defineProperty(reason, "providerCallback", { value: callback, configurable: true });
            }
            reject(reason);
          };
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
          entered.resolve();
        });
      } };
    },
  });
  const reading = observe(host.getAuthentication(instanceId, caller.signal));

  try {
    await within(entered.promise, 500, "The provider did not enter readiness.");
    caller.abort(callerReason);
    const result = await within(reading.result, 500, "The account read did not reject after caller abort.");
    assert.equal(nativeAborted, true);
    assert.equal(result.status, "rejected");
    assert.ok(result.error instanceof Error);
    assert.equal(result.error.name, "AbortError");
    assert.deepEqual({
      causeReachable: containsReference(result.error, cause),
      callbackReachable: containsReference(result.error, callback),
      callerKeys: Reflect.ownKeys(callerReason),
    }, { causeReachable: false, callbackReachable: false, callerKeys: Reflect.ownKeys(originalProperties) },
    "The provider's abort diagnostics must leave the public rejection and caller-owned reason untouched.");
    assert.deepEqual(Object.getOwnPropertyDescriptors(callerReason), originalProperties);
    await within(host.dispose(), 500, "Disposal did not join the aborted readiness read.");
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    caller.abort(callerReason);
    await finishDisposal(host);
    await reading.result;
  }
});
