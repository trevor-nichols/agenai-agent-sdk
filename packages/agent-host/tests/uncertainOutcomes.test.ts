// ------------------------------------------------------------------------------------------------
//                uncertainOutcomes.test.ts - Effects whose outcome is uncertain keep an owner until reconciled
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentProviderDriver } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import {
  AgentHostCleanupError, AgentHostError, createAgentHost, createInMemoryAgentSessionStore, type AgentHostAuthenticationState, type AgentSessionStore,
} from "../src/index.js";
import { cwd, settle } from "./fixtures.js";
import { PAUSED_INSTANCE, createPausedProvider, disposeReleasing, release } from "./support/pausedProvider.js";

function observe<Value>(promise: Promise<Value>) {
  const state: { done: boolean; ok?: boolean; value?: Value; error?: unknown } = { done: false };
  void promise.then((value) => Object.assign(state, { done: true, ok: true, value }), (error: unknown) => Object.assign(state, { done: true, ok: false, error }));
  return state;
}

test("one disposal confirms a sign-out its own abort left running, and fulfills once the harness completes it", async () => {
  const provider = createPausedProvider({ latches: ["sign_out"] });
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store });
  const signingOut = observe(host.signOut(PAUSED_INSTANCE));
  await settle();
  const disposal = observe(host.dispose());
  await settle();
  assert.deepEqual([signingOut.done, disposal.done, provider.signOutsLive.has(0), provider.instanceReleased()], [true, false, true, false]);
  assert.ok(signingOut.error instanceof AgentHostError && signingOut.error.code === "agent_host_authentication_failed");
  await release(provider, "sign_out");
  await settle();
  assert.deepEqual([disposal.ok, provider.signOutsLive.has(0), provider.instanceReleased()], [true, false, true]);
});

test("a failed opening's rollback deletes its record even when the save's acknowledgement and read-back both failed", async () => {
  const provider = createPausedProvider({ latches: ["open", "record_ack", "record_load"] });
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store });
  const opening = observe(host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "uncertain" }));
  await release(provider, "record_load");
  await release(provider, "open", "fail_owned");
  await settle();
  assert.ok(opening.error instanceof AgentHostCleanupError);
  await release(provider, "record_ack", "fail_owned");
  await release(provider, "record_load", "fail");
  await settle();
  assert.deepEqual([provider.stored.has("uncertain"), provider.liveOn(0)], [true, 1]);
  await opening.error.retryCleanup();
  assert.deepEqual([provider.stored.has("uncertain"), provider.liveOn(0)], [false, 0]);
  await host.dispose();
  assert.equal(provider.instanceReleased(), true);
});

/** A store that breaks the contract: it rejects a new record's save, then commits that insert later. */
async function staleRecordAfterBrokenSave() {
  const fake = createFakeAgentProvider();
  const memory = createInMemoryAgentSessionStore();
  const commit = Promise.withResolvers<void>();
  let late: Promise<void> | undefined;
  const store: AgentSessionStore = {
    ...memory,
    async save(record, expectedOwner) {
      if (expectedOwner === null && late === undefined) {
        late = commit.promise.then(() => memory.save(record, null));
        throw new Error("The store timed out while its insert was still pending.");
      }
      await memory.save(record, expectedOwner);
    },
    delete: (id, owner) => memory.delete(id, owner),
  };
  const first = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store });
  await assert.rejects(first.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "stale" }));
  await first.dispose();
  commit.resolve();
  await late;
  const stale = await memory.load("stale");
  assert.ok(stale, "The broken store committed the rejected insert after the opening failed.");
  assert.deepEqual([fake.snapshot().createdSessionIds, fake.snapshot().closeCounts], [["stale"], { stale: 1 }]);
  return { fake, memory, stale };
}

test("a stale record a broken store commits late leaves nothing live, and a harness that cannot resume it does not wedge its id", async () => {
  const { fake, memory, stale } = await staleRecordAfterBrokenSave();
  const cannotResume: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, resumption: { kind: "supported", resumeSession() {
      throw new Error("The harness has no session to resume.");
    } } } };
  } };
  const second = await createAgentHost({ drivers: [cannotResume], instances: [fake.definition], store: memory });
  const failed = (error: unknown) => error instanceof AgentHostError && error.code === "agent_host_provider_failed";
  await assert.rejects(second.resumeSession("stale"), failed);
  await assert.rejects(second.resumeSession("stale"), failed);
  assert.equal((await memory.load("stale"))?.owner, stale.owner, "A failed resume hands the record back unchanged.");
  await memory.delete("stale", stale.owner);
  await assert.rejects(second.resumeSession("stale"), (error) => error instanceof AgentHostError && error.code === "agent_host_session_unknown");
  assert.deepEqual(fake.snapshot().closeCounts, { stale: 1 });
  await second.dispose();
});

test("a stale record a harness can resume becomes an ordinary session whose close deletes it", async () => {
  const { fake, memory } = await staleRecordAfterBrokenSave();
  const second = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store: memory });
  const resumed = await second.resumeSession("stale");
  await resumed.close();
  assert.equal(await memory.load("stale"), null);
  assert.deepEqual([fake.snapshot().resumedSessionIds, fake.snapshot().closeCounts], [["stale"], { stale: 2 }]);
  await second.dispose();
});

test("a login queued after a completed one starts only after its account read, so its state carries the verified account", async () => {
  const provider = createPausedProvider({ latches: ["account"] });
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store });
  const first = await host.startAuthentication(PAUSED_INSTANCE, { flow: "terminal" });
  await settle();
  const flowId = first.flowId!;
  await host.respondToAuthentication(PAUSED_INSTANCE, { flowId, input: { kind: "terminal", data: provider.userCodes.get(flowId)! } });
  await settle();
  assert.equal(provider.loginsLive.size, 0, "The completed login drained while its account read was held.");
  const second = observe(host.startAuthentication(PAUSED_INSTANCE, { flow: "device_code" }));
  await settle();
  assert.equal(second.done, false, "The next login waited for the completed login's account read.");
  await release(provider, "account");
  await settle();
  assert.equal((second.value as AgentHostAuthenticationState | undefined)?.account.status, "authenticated");
  await disposeReleasing(provider, host);
});
