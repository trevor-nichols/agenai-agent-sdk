// ------------------------------------------------------------------------------------------------
//                store.test.ts - Session records, custom stores and resumption from a record
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import {
  AgentHostError,
  createAgentHost,
  createInMemoryAgentSessionStore,
  type AgentHostSessionRecord,
  type AgentSessionStore,
} from "../src/index.js";
import { cwd } from "./fixtures.js";

function recordingStore(): AgentSessionStore & { readonly calls: string[] } {
  const inner = createInMemoryAgentSessionStore();
  const calls: string[] = [];
  return {
    calls,
    async save(record, expectedOwner) {
      calls.push(`save:${record.sessionId}`);
      await inner.save(JSON.parse(JSON.stringify(record)) as AgentHostSessionRecord, expectedOwner);
    },
    async load(sessionId) { calls.push(`load:${sessionId}`); return inner.load(sessionId); },
    async delete(sessionId, owner) { calls.push(`delete:${sessionId}`); await inner.delete(sessionId, owner); },
  };
}

test("a session whose record cannot be saved is closed before openSession rejects with the store's diagnostics as data", async () => {
  const fake = createFakeAgentProvider();
  const failure = Object.assign(new Error("The store is read-only."), { code: "READ_ONLY" });
  const store: AgentSessionStore = { ...createInMemoryAgentSessionStore(), save: async () => { throw failure; } };
  const host = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store, limits: { maxLiveSessions: 1 } });
  const storeFailed = (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_store_failed" && error !== failure
    && JSON.stringify(error.store) === JSON.stringify({ name: "Error", code: "READ_ONLY", message: "The store is read-only." });
  await assert.rejects(host.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "unsaved:1" }), storeFailed);
  assert.deepEqual(fake.snapshot().closeCounts, { "unsaved:1": 1 });
  await assert.rejects(host.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "unsaved:2" }), storeFailed);
  await host.dispose();
});

test("a record is saved when the binding is created and a later host resumes it through the provider", async () => {
  const fake = createFakeAgentProvider();
  const store = recordingStore();
  const first = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store });
  const opened = await first.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "stored:1" });
  assert.deepEqual(store.calls, ["load:stored:1", "save:stored:1"]);
  const record = await store.load("stored:1");
  assert.match(record?.owner ?? "", /^owner:/u);
  assert.deepEqual({ ...record, createdAt: undefined, updatedAt: undefined }, {
    sessionId: "stored:1", instanceId: fake.definition.instanceId, providerKey: "fake-provider", workingDirectory: cwd,
    configuration: fake.snapshot().sessionConfigurations["stored:1"],
    binding: { conversationId: "fake-conversation:stored:1:1", historyAnchor: "fake-history:stored:1:1" },
    owner: record?.owner, createdAt: undefined, updatedAt: undefined,
  });
  await first.dispose();
  assert.ok(await store.load(opened.sessionId), "Host disposal keeps the record for a later host.");

  const second = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store });
  const resumed = await second.resumeSession("stored:1");
  assert.deepEqual(fake.snapshot().resumedSessionIds, ["stored:1"]);
  const acquired = await store.load("stored:1");
  assert.notEqual(acquired?.owner, record?.owner, "Resuming takes the record over under a new owner.");
  await assert.rejects(opened.close(), (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_session_superseded");
  assert.deepEqual(await store.load("stored:1"), acquired, "The first host's handle changes nothing once another host holds the record.");
  assert.equal((await resumed.run("Continue.", { onRequest: async () => null })).outcome, "completed");
  await resumed.close();
  assert.equal(store.calls.at(-1), "delete:stored:1");
  await assert.rejects(second.resumeSession("stored:1"),
    (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_session_unknown");
  await second.dispose();
});
