// ------------------------------------------------------------------------------------------------
//                providerFailureInspection.test.ts - Provider error inspection preserves cleanup ownership
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { createFakeAgentInstanceId, createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, createAgentHost } from "../src/index.js";
import { canary, observe, refusal, sessionId, setup, testOptions, withSession, within } from "./support/instrumentedProviders.js";

function containsProviderText(error: unknown) {
  return inspect(error, { showHidden: true, depth: null, customInspect: false, getters: true }).includes(canary);
}

test("a throwing nested close diagnostic is sanitized and native close remains retryable", testOptions, async () => {
  let closeAttempts = 0;
  let releaseSession: (() => Promise<void>) | undefined;
  let releaseInstance: (() => Promise<void>) | undefined;
  const metadata = {
    ...refusal("native_close_failed"),
    message: "Native close failed.",
    get category(): never { throw new Error(canary); },
  };
  const { fake, host, open } = await setup({
    modify(instance) {
      releaseInstance = async () => { await instance.dispose(); };
      return withSession(instance, (session) => {
        releaseSession = async () => { await session.close({ reason: "error" }); };
        return {
          ...session,
          async close(input) {
            closeAttempts += 1;
            if (closeAttempts === 1) throw new AgentHostError("agent_host_provider_failed", "Native close failed.", { failure: metadata });
            await session.close(input);
          },
        };
      });
    },
  });

  try {
    const session = await open();
    const closing = await within(observe(session.close()).result, 1_000, "The failed close did not reject.");
    assert.equal(closing.status, "rejected");
    const leaked = containsProviderText(closing.error);
    const disposal = observe(host.dispose());
    await observe(within(disposal.result, 1_000, "Disposal did not settle after a failed close diagnostic.")).result;
    const native = fake.snapshot();
    assert.deepEqual({
      leaked, disposal: disposal.status(), closeAttempts,
      nativeCloses: native.closeCounts[sessionId], instanceDisposals: native.instanceDisposeCount,
    }, { leaked: false, disposal: "fulfilled", closeAttempts: 2, nativeCloses: 1, instanceDisposals: 1 },
    "A throwing failure.category must stay private and leave the native close owned.");
  } finally {
    if (fake.snapshot().closeCounts[sessionId] === undefined) await releaseSession?.();
    if (fake.snapshot().instanceDisposeCount === 0) await releaseInstance?.();
  }
});

test("host construction exposes a cleanup retry when a later materialization is uninspectable", testOptions, async () => {
  const fake = createFakeAgentProvider();
  const second = { ...fake.definition, instanceId: createFakeAgentInstanceId("host-opaque-materialization:second") };
  const opaque = new Proxy({}, { getPrototypeOf() { throw new Error(canary); } });
  const materializations: string[] = [];
  let disposeAttempts = 0;
  let releaseInstance: (() => Promise<void>) | undefined;

  try {
    const creation = await observe(createAgentHost({
      instances: [fake.definition, second],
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
    })).result;
    assert.deepEqual(materializations, [fake.definition.instanceId, second.instanceId]);
    assert.equal(fake.snapshot().materializationCount, 1);
    assert.equal(creation.status, "rejected");
    assert.equal(creation.error === opaque, false, "Construction returned the uninspectable native rejection.");
    assert.ok(creation.error instanceof AgentHostCleanupError,
      `Construction lost the first instance's cleanup retry after ${disposeAttempts} native dispose attempts.`);
    assert.equal(containsProviderText(creation.error), false);
    assert.equal(disposeAttempts, 1);
    assert.equal(fake.snapshot().instanceDisposeCount, 0);
    await creation.error.retryCleanup();
    assert.equal(disposeAttempts, 2);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  } finally {
    if (fake.snapshot().instanceDisposeCount === 0) await releaseInstance?.();
  }
});
