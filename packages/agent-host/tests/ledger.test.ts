// ------------------------------------------------------------------------------------------------
//                ledger.test.ts - Native settlement and record ownership, forced exactly
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentProviderDriver } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, createAgentHost, createInMemoryAgentSessionStore } from "../src/index.js";
import { createInstanceLedger } from "../src/ledger.js";
import { cwd, settle } from "./fixtures.js";
import { PAUSED_INSTANCE, createPausedProvider, disposeReleasing, isPending, release } from "./support/pausedProvider.js";

const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;

function observe<Value>(promise: Promise<Value>) {
  const state: { done: boolean; ok?: boolean; value?: Value; error?: unknown } = { done: false };
  void promise.then((value) => Object.assign(state, { done: true, ok: true, value }), (error: unknown) => Object.assign(state, { done: true, ok: false, error }));
  return state;
}

async function pausedHost() {
  const provider = createPausedProvider();
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store });
  return { provider, host };
}

async function waitingTerminalLogin(provider: ReturnType<typeof createPausedProvider>, host: Awaited<ReturnType<typeof createAgentHost>>) {
  const started = await host.startAuthentication(PAUSED_INSTANCE, { flow: "terminal" });
  await release(provider, "login");
  await settle();
  return started.flowId!;
}

test("a session id is quiet only while no native entry and no fence names it", () => {
  const ledger = createInstanceLedger(() => new AgentHostError("agent_host_disposed", "Disposed."));
  const entry = ledger.start("control", "work", undefined, "session:a");
  assert.deepEqual([ledger.quiet("session:a"), ledger.quiet("session:b")], [false, true]);
  const fence = entry.fence("session", [new Error("unsettled")], async () => undefined, "session:a");
  assert.equal(ledger.quiet("session:a"), false);
  fence.clear();
  assert.equal(ledger.quiet("session:a"), true);
});

// ------------------------------------------------------------------------------------------------
//                Logins
// ------------------------------------------------------------------------------------------------

test("a completed login keeps new sessions out until its reader's own cleanup has finished", async () => {
  const { provider, host } = await pausedHost();
  const flowId = await waitingTerminalLogin(provider, host);
  const answering = host.respondToAuthentication(PAUSED_INSTANCE, { flowId, input: { kind: "terminal", data: provider.userCodes.get(flowId)! } });
  await release(provider, "respond");
  await answering;
  await settle();
  assert.equal((await host.getAuthentication(PAUSED_INSTANCE)).phase, "succeeded");
  assert.equal(isPending(provider, "login_cleanup"), true);
  await assert.rejects(host.openSession({ instanceId: PAUSED_INSTANCE, cwd }), hostError("agent_host_authentication_in_progress"));
  assert.deepEqual(provider.opensDuringLogin, []);
  await release(provider, "login_cleanup");
  await settle();
  const opening = host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "after-login" });
  await release(provider, "open");
  await release(provider, "record_save");
  assert.equal((await opening).sessionId, "after-login");
  await disposeReleasing(provider, host);
});

test("an accepted cancel keeps a login whose cleanup failed retained until a finished cancel", async () => {
  const { provider, host } = await pausedHost();
  const canceling = observe(host.cancelAuthentication(PAUSED_INSTANCE, await waitingTerminalLogin(provider, host)));
  await release(provider, "login_cleanup", "fail");
  await settle();
  await release(provider, "cancel", "fail_owned");
  await settle();
  const cleanup = canceling.error;
  assert.ok(cleanup instanceof AgentHostCleanupError);
  const accepted = observe(cleanup.retryCleanup());
  await release(provider, "cancel", "fail_owned");
  await settle();
  assert.ok(hostError("agent_host_authentication_unsettled")(accepted.error));
  await assert.rejects(host.openSession({ instanceId: PAUSED_INSTANCE, cwd }), hostError("agent_host_authentication_in_progress"));
  const finished = observe(cleanup.retryCleanup());
  await release(provider, "cancel");
  await settle();
  assert.deepEqual([finished.ok, provider.loginsLive.size], [true, 0]);
  await disposeReleasing(provider, host);
});

test("a login waits for a native session opening already in flight", async () => {
  const { provider, host } = await pausedHost();
  const opening = host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "first" });
  await settle();
  assert.equal(isPending(provider, "open"), true);
  const starting = observe(host.startAuthentication(PAUSED_INSTANCE, { flow: "terminal" }));
  await settle();
  assert.deepEqual([starting.done, provider.loginsLive.size], [false, 0]);
  await release(provider, "open");
  await release(provider, "record_save");
  await opening;
  await settle();
  assert.deepEqual([starting.ok, provider.loginsDuringOpen], [true, []]);
  await disposeReleasing(provider, host);
  assert.deepEqual([provider.loginsLive.size, provider.instanceReleased()], [0, true]);
});

test("no session opens natively in any tick while a failed login reader hands its owner to a fence", async () => {
  const provider = createPausedProvider({ latches: ["login"] });
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store });
  await host.startAuthentication(PAUSED_INSTANCE, { flow: "terminal" });
  await release(provider, "login", "fail_owned");
  const openings: Promise<unknown>[] = [];
  for (let tick = 0; tick < 40; tick += 1) {
    openings.push(host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: `during-${tick}` })
      .then(() => "opened", (error: unknown) => (error as AgentHostError).code));
    await Promise.resolve();
  }
  assert.deepEqual(new Set(await Promise.all(openings)), new Set(["agent_host_authentication_in_progress"]));
  assert.deepEqual(provider.opensDuringLogin, []);
  await disposeReleasing(provider, host);
  assert.deepEqual([provider.loginsLive.size, provider.instanceReleased()], [0, true]);
});

// ------------------------------------------------------------------------------------------------
//                Reads and Requests
// ------------------------------------------------------------------------------------------------

test("disposal waits for a catalog read whose provider ignores its signal, after the caller aborted", async () => {
  const fake = createFakeAgentProvider();
  let finish!: () => void;
  let providerSignal: AbortSignal | undefined;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, configuration: { async listConfiguration({ signal } = {}) {
      providerSignal = signal;
      await new Promise<void>((resolve) => { finish = resolve; });
      return instance.configuration!.listConfiguration();
    } } };
  } };
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition] });
  const caller = new AbortController();
  const reading = observe(host.listConfiguration(fake.definition.instanceId, caller.signal));
  await settle();
  caller.abort();
  await settle();
  assert.deepEqual([reading.ok, reading.error === caller.signal.reason, providerSignal?.aborted], [false, true, true]);
  const disposal = observe(host.dispose());
  await settle();
  assert.deepEqual([disposal.done, fake.snapshot().instanceDisposeCount], [false, 0]);
  finish();
  await settle();
  assert.deepEqual([disposal.ok, fake.snapshot().instanceDisposeCount], [true, 1]);
});

test("disposal aborts an opening's catalog read, and the opening rejects only once the provider's read has settled", async () => {
  const fake = createFakeAgentProvider();
  let finish!: () => void;
  let providerSignal: AbortSignal | undefined;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, configuration: { async listConfiguration({ signal } = {}) {
      providerSignal = signal;
      await new Promise<void>((resolve) => { finish = resolve; });
      return instance.configuration!.listConfiguration();
    } } };
  } };
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition] });
  const opening = observe(host.openSession({ instanceId: fake.definition.instanceId, cwd }));
  await settle();
  const disposal = observe(host.dispose());
  await settle();
  assert.deepEqual([providerSignal?.aborted, opening.done, disposal.done], [true, false, false]);
  finish();
  await settle();
  assert.ok(hostError("agent_host_disposed")(opening.error), String(opening.error));
  assert.deepEqual([disposal.ok, fake.snapshot().createdSessionIds, fake.snapshot().instanceDisposeCount], [true, [], 1]);
});

test("the request deadline aborts a native resolution still with the harness and ends the turn natively", { timeout: 5_000 }, async () => {
  const fake = createFakeAgentProvider();
  let aborts = 0;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      return { ...session, startTurn(turnInput) {
        return { ...session.startTurn(turnInput), resolveRequest: ({ signal }) => new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => { aborts += 1; reject(signal.reason); }, { once: true });
        }) };
      } };
    } } };
  } };
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition], limits: { requestTimeoutMs: 20 } });
  const session = await host.openSession({ instanceId: fake.definition.instanceId, cwd });
  await assert.rejects(session.run("Leave the cancel with the harness."), hostError("agent_host_request_unsettled"));
  const native = fake.snapshot();
  assert.deepEqual([aborts, native.interruptedTurnIds.length + (native.closeCounts[session.sessionId] ?? 0) > 0], [1, true]);
  await host.dispose();
});

// ------------------------------------------------------------------------------------------------
//                Records
// ------------------------------------------------------------------------------------------------

test("a takeover whose native resume fails hands the record back, so its first owner still closes it", async () => {
  const fake = createFakeAgentProvider();
  const store = createInMemoryAgentSessionStore();
  const first = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store });
  const second = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition], store, limits: { maxLiveSessions: 1 } });
  const instanceId = fake.definition.instanceId;
  const owned = await first.openSession({ instanceId, cwd, sessionId: "owned" });
  const occupying = await second.openSession({ instanceId, cwd, sessionId: "occupying" });
  const before = (await store.load("owned"))?.owner;
  await assert.rejects(second.resumeSession("owned"), hostError("agent_host_capacity_exceeded"));
  assert.equal((await store.load("owned"))?.owner, before);
  await owned.close();
  assert.equal(await store.load("owned"), null);
  await occupying.close();
  await Promise.all([first.dispose(), second.dispose()]);
});

test("a parked handle whose record another host takes over before the store acknowledges never resumes natively", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const provider = createPausedProvider({ latches: ["record_ack"] });
  const hosts = await Promise.all([{ idleTtlMs: 1_000 }, {}].map((limits) =>
    createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store, limits })));
  const opening = hosts[0]!.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "parked" });
  await release(provider, "record_ack");
  const original = await opening;
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(provider.liveFor(0, "parked"), 0);
  const stale = observe(original.run("Reopen the parked session."));
  await settle();
  const takeover = observe(hosts[1]!.resumeSession("parked"));
  await settle();
  assert.deepEqual(provider.pending.map((latch) => latch.kind), ["record_ack", "record_ack"]);
  provider.pending[1]!.release("succeed");
  await settle();
  assert.equal(takeover.ok, true);
  provider.pending[0]!.release("succeed");
  await settle();
  assert.ok(hostError("agent_host_session_superseded")(stale.error), String(stale.error));
  assert.deepEqual([provider.liveFor(0, "parked"), provider.liveFor(1, "parked")], [0, 1]);
  await takeover.value!.close();
  await Promise.all(hosts.map((host) => host.dispose()));
});
