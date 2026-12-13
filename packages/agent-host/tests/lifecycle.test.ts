// ------------------------------------------------------------------------------------------------
//                lifecycle.test.ts - Steering, branching, disposal and retryable cleanup
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentProviderDriver } from "@agen-ai/agent-runtime";
import type { FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, createInMemoryAgentSessionStore } from "../src/index.js";
import { cwd, fakeCapabilities, fakeHost } from "./fixtures.js";

test("steer and branch exist only when the instance supports them", async () => {
  const { fake, host, instanceId } = await fakeHost();
  const session = await host.openSession({ instanceId, cwd, sessionId: "lifecycle:source" });
  const result = await session.run("Steer me.", {
    onEvent: async (event) => {
      if (event.type === "content.delta") assert.deepEqual(await session.steer!("Also check the tests."), { status: "delivered" });
    },
    onRequest: async () => null,
  });
  assert.deepEqual(fake.snapshot().steeringInputs.map((input) => input.parts), [[{ type: "text", text: "Also check the tests." }]]);
  const branch = await session.branch!({ throughTurnId: result.turnId, sessionId: "lifecycle:branch" });
  assert.deepEqual(fake.snapshot().branchedSessionIds, ["lifecycle:branch"]);
  assert.equal((await branch.run("Continue the branch.", { onRequest: async () => null })).outcome, "completed");
  await host.dispose();

  const plain = await fakeHost({ fake: { capabilities: fakeCapabilities({
    sessions: { create: true, resume: true, branch: { kind: "unsupported" } },
    turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: true, steer: { kind: "unsupported" } },
  }) } });
  const unsupported = await plain.host.openSession({ instanceId: plain.instanceId, cwd });
  assert.deepEqual([unsupported.steer, unsupported.branch], [undefined, undefined]);
  await plain.host.dispose();
});

test("dispose closes every session, keeps their records and disposes the registry", async () => {
  const store = createInMemoryAgentSessionStore();
  const { fake, host, instanceId } = await fakeHost({ store });
  await host.openSession({ instanceId, cwd, sessionId: "dispose:1" });
  await host.openSession({ instanceId, cwd, sessionId: "dispose:2" });
  await host.dispose();
  assert.deepEqual(fake.snapshot().closeCounts, { "dispose:1": 1, "dispose:2": 1 });
  assert.equal(fake.snapshot().instanceDisposeCount, 1);
  assert.ok(await store.load("dispose:1"));
  await assert.rejects(host.openSession({ instanceId, cwd }),
    (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_disposed");
});

function failingFirstClose(fake: FakeAgentProvider, failure: Error): AgentProviderDriver {
  let failed = false;
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      return { ...session, async close(closeInput) {
        if (!failed) { failed = true; throw failure; }
        await session.close(closeInput);
      } };
    } } };
  } };
}

test("a failed close surfaces AgentHostCleanupError whose retryCleanup finishes the close", async () => {
  const failure = new Error("Native cleanup is still running.");
  const store = createInMemoryAgentSessionStore();
  const { fake, host, instanceId } = await fakeHost({ store, driver: (provider) => failingFirstClose(provider, failure) });
  const session = await host.openSession({ instanceId, cwd, sessionId: "cleanup:1" });
  let cleanup: AgentHostCleanupError | undefined;
  await assert.rejects(session.close(), (error: unknown) => {
    cleanup = error instanceof AgentHostCleanupError ? error : undefined;
    return cleanup !== undefined;
  });
  assert.ok(await store.load("cleanup:1"), "The record stays until cleanup finishes.");
  await cleanup!.retryCleanup();
  assert.equal(fake.snapshot().closeCounts["cleanup:1"], 1);
  assert.equal(await store.load("cleanup:1"), null);
  await host.dispose();
});
