// ------------------------------------------------------------------------------------------------
//                teardown.test.ts - Shutdown, cleanup owners, request settlement and errors, forced with a paused provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import type { AgentProviderDriver } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, createAgentHost, type AgentHost } from "../src/index.js";
import { approveOnce, cwd, settle } from "./fixtures.js";
import {
  ALL_LATCHES, CANARY, PAUSED_INSTANCE, createPausedProvider, disposeReleasing, isPending, release, totalLive, type LatchKind, type PausedProvider,
} from "./support/pausedProvider.js";

const WITH_RESOLVE = ALL_LATCHES.filter((kind) => !["catalog", "account", "record_ack", "record_load", "dispose", "readiness"].includes(kind));
const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;
const noCanary = (value: unknown) => assert.equal(inspect(value, { showHidden: true, depth: null }).includes(CANARY), false);

function observe<Value>(promise: Promise<Value>) {
  const state: { done: boolean; ok?: boolean; value?: Value; error?: unknown } = { done: false };
  void promise.then((value) => Object.assign(state, { done: true, ok: true, value }), (error: unknown) => Object.assign(state, { done: true, ok: false, error }));
  return state;
}

async function pausedHost(latches?: readonly LatchKind[]) {
  const provider = createPausedProvider(latches === undefined ? {} : { latches });
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store, limits: { requestTimeoutMs: 60_000 } });
  return { provider, host };
}

async function releaseAll(provider: PausedProvider) {
  for (let quiet = 0; quiet < 3;) {
    const latch = provider.pending[0];
    if (latch === undefined) quiet += 1;
    else { quiet = 0; latch.release("succeed"); }
    await settle();
  }
}

async function openSession(provider: PausedProvider, host: AgentHost, sessionId = "s1") {
  const opening = host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId });
  await release(provider, "open");
  await release(provider, "record_save");
  return opening;
}

// ------------------------------------------------------------------------------------------------
//                Sessions and Disposal
// ------------------------------------------------------------------------------------------------

test("close and dispose settle with a stream consumer paused after its first event", async (t) => {
  for (const shutdown of ["close", "dispose"] as const) {
    await t.test(shutdown, async () => {
      const { provider, host } = await pausedHost();
      const session = await openSession(provider, host);
      const iterator = session.stream("Read one event.")[Symbol.asyncIterator]();
      const first = iterator.next();
      await release(provider, "turn");
      assert.equal((await first).done, false);
      const stopping = observe(shutdown === "close" ? session.close() : host.dispose());
      await releaseAll(provider);
      assert.deepEqual([stopping.ok, totalLive(provider), provider.stored.has("s1")], [true, 0, shutdown === "dispose"]);
      await iterator.return?.();
      await host.dispose();
    });
  }
});

test("a close requested while disposal closes the session still deletes its record", async () => {
  const { provider, host } = await pausedHost();
  const session = await openSession(provider, host);
  const disposal = observe(host.dispose());
  await settle();
  assert.equal(isPending(provider, "close"), true);
  const closing = observe(session.close());
  await releaseAll(provider);
  assert.deepEqual([disposal.ok, closing.ok, provider.stored.has("s1"), provider.instanceReleased()], [true, true, false, true]);
});

test("an opening that fails with owned native cleanup keeps its record and id fence until that cleanup, then rolls back", async () => {
  const { provider, host } = await pausedHost();
  const opening = observe(host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "s1" }));
  await release(provider, "open", "fail_owned");
  await release(provider, "record_save");
  await settle();
  assert.ok(opening.error instanceof AgentHostCleanupError);
  assert.equal(provider.stored.has("s1"), true);
  await assert.rejects(host.resumeSession("s1"), hostError("agent_host_session_unsettled"));
  const retry = observe(opening.error.retryCleanup());
  await settle();
  assert.deepEqual([retry.done, provider.stored.has("s1"), totalLive(provider)], [false, true, 1]);
  await release(provider, "open_cleanup");
  await release(provider, "record_delete");
  await settle();
  assert.deepEqual([retry.ok, provider.stored.has("s1"), provider.deletes.map(({ sessionId, liveAtDelete }) => ({ sessionId, liveAtDelete }))],
    [true, false, [{ sessionId: "s1", liveAtDelete: 0 }]]);
  await assert.rejects(host.resumeSession("s1"), hostError("agent_host_session_unknown"));
  await host.dispose();
});

test("disposal keeps the provider instance until a failed native close is retried", async () => {
  const { provider, host } = await pausedHost();
  await openSession(provider, host);
  const first = observe(host.dispose());
  await release(provider, "close", "fail");
  await settle();
  assert.ok(first.error instanceof AgentHostCleanupError);
  noCanary(first.error);
  assert.deepEqual([provider.instanceReleased(), totalLive(provider)], [false, 1]);
  const retry = observe(first.error.retryCleanup());
  await release(provider, "close");
  await settle();
  assert.deepEqual([retry.ok, provider.instanceReleased(), totalLive(provider), provider.callsAfterRelease], [true, true, 0, []]);
});

test("disposal aborts an opening's catalog read, and the opening ends without opening natively", async () => {
  const { provider, host } = await pausedHost([...WITH_RESOLVE, "catalog"]);
  const opening = observe(host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId: "s1" }));
  const reading = new AbortController();
  const listing = observe(host.listConfiguration(PAUSED_INSTANCE, reading.signal));
  await settle();
  reading.abort();
  await settle();
  assert.deepEqual([listing.error === reading.signal.reason, opening.done, provider.pending.map((latch) => latch.kind)], [true, false, ["catalog"]]);
  const disposal = observe(host.dispose());
  await settle();
  assert.ok(hostError("agent_host_disposed")(opening.error), String(opening.error));
  assert.deepEqual([disposal.ok, provider.instanceReleased(), provider.pending.length, provider.fake.snapshot().createdSessionIds], [true, true, 0, []]);
});

test("disposal joins a sign-in read that the instance's readiness answers", async () => {
  const fake = createFakeAgentProvider();
  const effects: string[] = [];
  let finish!: () => void;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance,
      async checkReadiness(input) {
        effects.push("readiness entered");
        await new Promise<void>((resolve) => { finish = resolve; });
        effects.push("readiness settled");
        return instance.checkReadiness(input);
      },
      async dispose() {
        effects.push("instance disposed");
        await instance.dispose();
      } };
  } };
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition] });
  const reading = observe(host.getAuthentication(fake.definition.instanceId));
  await settle();
  const disposal = observe(host.dispose());
  await settle();
  assert.deepEqual([disposal.done, effects], [false, ["readiness entered"]]);
  finish();
  await settle();
  assert.deepEqual([reading.ok, disposal.ok, effects], [true, true, ["readiness entered", "readiness settled", "instance disposed"]]);
});

// ------------------------------------------------------------------------------------------------
//                Login Cleanup
// ------------------------------------------------------------------------------------------------

async function waitingLogin(provider: PausedProvider, host: AgentHost, flow: "device_code" | "terminal" = "device_code") {
  const started = await host.startAuthentication(PAUSED_INSTANCE, { flow });
  await release(provider, "login");
  await settle();
  return started.flowId!;
}

test("a login whose own cleanup fails before a finished cancel is reported by cancel and owned until the harness's cancel settles it", async () => {
  const { provider, host } = await pausedHost();
  const canceling = observe(host.cancelAuthentication(PAUSED_INSTANCE, await waitingLogin(provider, host, "terminal")));
  await release(provider, "login_cleanup", "fail");
  await settle();
  await release(provider, "cancel", "fail_owned");
  await settle();
  const cleanup = canceling.error;
  assert.ok(cleanup instanceof AgentHostCleanupError);
  assert.ok(hostError("agent_host_authentication_failed")(cleanup.errors[0]));
  noCanary([canceling.error, await host.getAuthentication(PAUSED_INSTANCE)]);
  await assert.rejects(host.openSession({ instanceId: PAUSED_INSTANCE, cwd }), hostError("agent_host_authentication_in_progress"));
  await assert.rejects(host.startAuthentication(PAUSED_INSTANCE, { flow: "device_code" }), (error) => error === canceling.error);
  const disposal = observe(host.dispose());
  await release(provider, "cancel");
  await settle();
  assert.deepEqual([disposal.ok, provider.loginsLive.size, provider.instanceReleased()], [true, 0, true]);
});

test("disposal reports a login cleanup that fails before a finished cancel, and the next disposal settles it", async () => {
  const { provider, host } = await pausedHost();
  await waitingLogin(provider, host, "terminal");
  const first = observe(host.dispose());
  await release(provider, "login_cleanup", "fail");
  await settle();
  await release(provider, "cancel", "fail_owned");
  await settle();
  const cleanup = first.error;
  assert.ok(cleanup instanceof AgentHostCleanupError);
  assert.ok(cleanup.errors[0] instanceof AgentHostError);
  assert.deepEqual([provider.loginsLive.size, provider.instanceReleased()], [1, false]);
  const second = observe(host.dispose());
  await release(provider, "cancel");
  await settle();
  assert.deepEqual([second.ok, provider.loginsLive.size, provider.instanceReleased()], [true, 0, true]);
});

// ------------------------------------------------------------------------------------------------
//                Request Settlement
// ------------------------------------------------------------------------------------------------

test("an answer the harness reports unavailable ends the turn natively as unsettled", async () => {
  const { provider, host } = await pausedHost(WITH_RESOLVE);
  const session = await openSession(provider, host);
  const running = observe(session.run("Answer.", { onRequest: approveOnce }));
  await release(provider, "turn");
  await release(provider, "resolve", "fail_owned");
  await release(provider, "interrupt");
  await settle();
  assert.ok(hostError("agent_host_request_unsettled")(running.error), String(running.error));
  assert.deepEqual([provider.fake.snapshot().interruptedTurnIds.length, provider.requests.size], [1, 0]);
  await releaseAll(provider);
});

test("an answer past the request's expiry falls back to the host's cancel and the turn continues", async () => {
  const { provider, host } = await pausedHost(WITH_RESOLVE);
  const session = await openSession(provider, host);
  const running = observe(session.run("Answer expiring.", { onRequest: approveOnce }));
  await release(provider, "turn");
  await release(provider, "resolve");
  await settle();
  assert.deepEqual([running.ok, provider.fake.snapshot().resolutions.map((resolution) => resolution.disposition)], [true, ["canceled"]]);
  await releaseAll(provider);
});

test("an interruption the harness refuses leaves the open request to the host's own cancel", async () => {
  const { provider, host } = await pausedHost(WITH_RESOLVE);
  const session = await openSession(provider, host);
  const running = observe(session.run("Wait.", { onRequest: () => new Promise(() => {}) }));
  await release(provider, "turn");
  await settle();
  const interrupting = observe(session.interrupt());
  await release(provider, "interrupt", "fail");
  await release(provider, "resolve");
  await settle();
  assert.ok(hostError("agent_host_provider_failed")(interrupting.error));
  noCanary(interrupting.error);
  assert.deepEqual([running.ok, provider.requests.size, provider.fake.snapshot().resolutions.map((resolution) => resolution.disposition)],
    [true, 0, ["canceled"]]);
  await releaseAll(provider);
});

test("a cancel still in flight when the output callback throws outranks the callback's error", async () => {
  const { provider, host } = await pausedHost(WITH_RESOLVE);
  const session = await openSession(provider, host);
  const running = observe(session.run("Fail while canceling.", {
    onOutput: (output) => { if (output.kind === "event" && output.event.type === "request.opened") throw new Error("The callback failed."); },
  }));
  await release(provider, "turn");
  await releaseAll(provider);
  assert.ok(hostError("agent_host_request_unsettled")(running.error), String(running.error));
});

// ------------------------------------------------------------------------------------------------
//                Public Errors
// ------------------------------------------------------------------------------------------------

test("materialization, steering and login command failures keep provider metadata and never its text", async () => {
  const failing = createPausedProvider();
  const creating = await createAgentHost({ drivers: [failing.failingDriver], instances: [failing.definition] }).then(() => null, (error: unknown) => error);
  assert.ok(creating instanceof AgentHostError);
  assert.equal(creating.failure?.code, `paused_materialize_failed:${PAUSED_INSTANCE}`);
  noCanary(creating);

  const { provider, host } = await pausedHost();
  const session = await openSession(provider, host);
  void session.run("Steer.", { onRequest: async () => null }).catch(() => undefined);
  await settle();
  const steering = observe(session.steer!({ parts: [{ type: "text", text: "Change direction." }] }));
  await release(provider, "steer", "fail");
  await settle();
  assert.equal(steering.value?.status, "rejected");
  assert.equal(steering.value.error.code, "paused_steer_failed:s1");
  noCanary(steering.value);
  const closing = session.close();
  await releaseAll(provider);
  await closing;

  const flowId = await waitingLogin(provider, host);
  const canceling = observe(host.cancelAuthentication(PAUSED_INSTANCE, flowId));
  await release(provider, "cancel", "fail");
  await settle();
  assert.ok(hostError("agent_host_authentication_failed")(canceling.error));
  assert.equal((canceling.error as AgentHostError).failure?.code, `paused_cancel_failed:${flowId}`);
  noCanary(canceling.error);
  assert.equal(provider.loginsLive.has(flowId), true, "A cancel the harness refused leaves its login live and fenced.");
  await disposeReleasing(provider, host);
  assert.deepEqual([provider.loginsLive.size, provider.instanceReleased()], [0, true]);
});
