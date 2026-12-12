// ------------------------------------------------------------------------------------------------
//                registryRejectionInspection.test.ts - An uninspectable rejection preserves registry rollback ownership
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentProviderRegistryCleanupError, createAgentProviderRegistry } from "../src/index.js";
import { createFakeAgentInstanceId, createFakeAgentProvider } from "../src/testing/index.js";

test("registry construction exposes a cleanup retry when a later materialization is uninspectable", async () => {
  const fake = createFakeAgentProvider();
  const second = { ...fake.definition, instanceId: createFakeAgentInstanceId("registry-opaque-materialization:second") };
  const opaque = new Proxy({}, {
    getPrototypeOf() { throw new Error("Do not inspect the native materialization failure."); },
  });
  const materializations: string[] = [];
  let disposeAttempts = 0;
  let releaseInstance: (() => Promise<void>) | undefined;

  try {
    const error = await createAgentProviderRegistry({
      definitions: [fake.definition, second],
      drivers: [{
        ...fake.driver,
        async materialize(definition) {
          materializations.push(definition.instanceId);
          if (definition.instanceId === second.instanceId) throw opaque;
          const instance = await fake.driver.materialize(definition);
          releaseInstance = async () => { await instance.dispose(); };
          return {
            ...instance,
            async dispose() {
              disposeAttempts += 1;
              if (disposeAttempts === 1) throw new Error("First instance disposal failed.");
              await instance.dispose();
            },
          };
        },
      }],
    }).then(() => null, (failure: unknown) => failure);
    assert.deepEqual(materializations, [fake.definition.instanceId, second.instanceId]);
    assert.equal(fake.snapshot().materializationCount, 1);
    assert.equal(error === opaque, false, "Construction returned the uninspectable native rejection.");
    assert.ok(error instanceof AgentProviderRegistryCleanupError,
      `Registry construction lost the first instance's cleanup retry after ${disposeAttempts} native dispose attempts.`);
    assert.equal(disposeAttempts, 1);
    assert.equal(fake.snapshot().instanceDisposeCount, 0);
    await error.retryCleanup();
    assert.equal(disposeAttempts, 2);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    if (fake.snapshot().instanceDisposeCount === 0) await releaseInstance?.();
  }
});
