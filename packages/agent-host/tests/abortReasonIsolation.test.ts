// ------------------------------------------------------------------------------------------------
//                abortReasonIsolation.test.ts - Disposed reads keep provider diagnostics private
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostError, createInMemoryAgentSessionStore } from "../src/index.js";
import { finishDisposal, observe, setup, testOptions, within } from "./support/instrumentedProviders.js";

function reachableThroughOwnProperties(root: unknown) {
  const visited = new Set<unknown>();

  function visit(value: unknown) {
    if (visited.has(value)) return;
    visited.add(value);
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
    for (const key of Reflect.ownKeys(value)) visit(Reflect.get(value, key));
  }

  visit(root);
  return visited;
}

test("a disposed catalog read excludes the provider's additions to its abort reason", testOptions, async () => {
  const entered = Promise.withResolvers<void>();
  const fixtureAbort = new AbortController();
  const cause = { diagnostic: "Native catalog read stopped." };
  const callback = () => cause.diagnostic;
  const nativeEffects: string[] = [];
  const { host, instanceId } = await setup({
    host: { store: createInMemoryAgentSessionStore() },
    modify(instance) {
      const { configuration } = instance;
      assert.ok(configuration);
      return {
        ...instance,
        configuration: { ...configuration, async listConfiguration({ signal } = {}) {
          assert.ok(signal);
          const stop = AbortSignal.any([signal, fixtureAbort.signal]);
          return await new Promise<never>((_, reject) => {
            const abort = () => {
              const reason: unknown = stop.reason;
              if (signal.aborted) {
                if (reason !== null && typeof reason === "object") {
                  Reflect.defineProperty(reason, "cause", { value: cause, configurable: true });
                  Reflect.defineProperty(reason, "providerCallback", { value: callback, configurable: true });
                }
                nativeEffects.push("catalog read rejected on abort");
              }
              reject(reason);
            };
            if (stop.aborted) abort();
            else stop.addEventListener("abort", abort, { once: true });
            entered.resolve();
          });
        } },
        async dispose() {
          await instance.dispose();
          nativeEffects.push("instance disposed");
        },
      };
    },
  });

  const read = observe(host.listConfiguration(instanceId));
  try {
    await within(entered.promise, 500, "The provider did not enter its catalog read.");
    const [result] = await within(Promise.all([read.result, host.dispose()]), 500, "Disposal did not settle the native catalog read.");
    assert.deepEqual(nativeEffects, ["catalog read rejected on abort", "instance disposed"]);
    assert.equal(result.status, "rejected");
    assert.ok(result.error instanceof AgentHostError);
    assert.equal(result.error.code, "agent_host_disposed");
    const reachable = reachableThroughOwnProperties(result.error);
    assert.deepEqual({ cause: reachable.has(cause), callback: reachable.has(callback) }, { cause: false, callback: false },
      "The public disposal error exposed the provider's diagnostic cause and callback by identity.");
  } finally {
    fixtureAbort.abort();
    await read.result;
    await finishDisposal(host);
  }
});
