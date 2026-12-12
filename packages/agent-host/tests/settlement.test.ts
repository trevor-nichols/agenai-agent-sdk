// ------------------------------------------------------------------------------------------------
//                settlement.test.ts - Each reviewed interleaving, forced exactly with a paused provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentProviderDriver } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider, type FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostCleanupError, AgentHostError, createAgentHost, createInMemoryAgentSessionStore, type AgentHost } from "../src/index.js";
import { cwd, settle } from "./fixtures.js";
import { CANARY, PAUSED_INSTANCE, createPausedProvider, isPending, release, totalLive, type PausedProvider } from "./support/pausedProvider.js";

const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;
const settled = (promise: Promise<unknown>) => {
  const state = { done: false, ok: false };
  void promise.then(() => { state.done = true; state.ok = true; }, () => { state.done = true; });
  return state;
};

async function pausedHost(limits: Readonly<{ idleTtlMs?: number; maxLiveSessions?: number }> = {}) {
  const provider = createPausedProvider();
  const host = await createAgentHost({ drivers: [provider.driver], instances: [provider.definition], store: provider.store, limits });
  return { provider, host };
}

async function openSession(provider: PausedProvider, host: AgentHost, sessionId: string) {
  const opening = host.openSession({ instanceId: PAUSED_INSTANCE, cwd, sessionId });
  await release(provider, "open");
  await release(provider, "record_save");
  return opening;
}

async function waitingLogin(provider: PausedProvider, host: AgentHost, flow: "terminal" | "device_code") {
  const started = await host.startAuthentication(PAUSED_INSTANCE, { flow });
  await release(provider, "login");
  await settle();
  return started.flowId!;
}

// ------------------------------------------------------------------------------------------------
//                Authentication
// ------------------------------------------------------------------------------------------------

test("a cancel reaches the harness past a terminal response still in it, a new login waits, and the response's failure stays with its own flow", async () => {
  const { provider, host } = await pausedHost();
  const first = await waitingLogin(provider, host, "terminal");
  const responding = host.respondToAuthentication(PAUSED_INSTANCE, { flowId: first, input: { kind: "terminal", data: "123\n" } });
  responding.catch(() => undefined);
  await settle();
  const canceling = settled(host.cancelAuthentication(PAUSED_INSTANCE, first));
  const starting = host.startAuthentication(PAUSED_INSTANCE, { flow: "device_code" });
  await settle();
  assert.deepEqual([isPending(provider, "cancel"), isPending(provider, "login")], [true, false]);
  await release(provider, "cancel");
  await release(provider, "login_cleanup");
  await settle();
  assert.deepEqual([canceling.done, isPending(provider, "login")], [false, false], "The cancel joins the response it was dispatched past.");
  await release(provider, "respond", "fail");
  await assert.rejects(responding, hostError("agent_host_authentication_failed"));
  await settle();
  assert.deepEqual([canceling.ok, provider.fake.snapshot().authentication.cancels.length], [true, 1]);
  const second = (await starting).flowId!;
  await release(provider, "login");
  await settle();
  const state = await host.getAuthentication(PAUSED_INSTANCE);
  assert.deepEqual([state.flowId, state.phase, state.error], [second, "waiting", undefined]);
  void host.cancelAuthentication(PAUSED_INSTANCE, second);
  await release(provider, "cancel");
  await release(provider, "login_cleanup");
  await host.dispose();
});

test("a new login waits until the previous attempt's own cleanup has finished", async (t) => {
  for (const ending of ["canceled", "failed by the harness"] as const) {
    await t.test(ending, async () => {
      const { provider, host } = await pausedHost();
      const started = await host.startAuthentication(PAUSED_INSTANCE, { flow: "device_code" });
      await release(provider, "login", ending === "canceled" ? "succeed" : "fail");
      await settle();
      const canceling = settled(ending === "canceled" ? host.cancelAuthentication(PAUSED_INSTANCE, started.flowId!) : Promise.resolve());
      if (ending === "canceled") await release(provider, "cancel");
      const starting = host.startAuthentication(PAUSED_INSTANCE, { flow: "device_code" });
      await settle();
      assert.deepEqual([ending === "canceled" ? canceling.done : false, isPending(provider, "login")], [false, false]);
      await release(provider, "login_cleanup");
      const second = (await starting).flowId!;
      await release(provider, "login");
      void host.cancelAuthentication(PAUSED_INSTANCE, second);
      await release(provider, "cancel");
      await release(provider, "login_cleanup");
      await host.dispose();
    });
  }
});

test("a sign-out the harness throws on fails without the harness's text in the error or the state", async () => {
  const { provider, host } = await pausedHost();
  const signingOut = host.signOut(PAUSED_INSTANCE);
  await release(provider, "sign_out", "fail");
  const error: unknown = await signingOut.catch((caught: unknown) => caught);
  assert.ok(hostError("agent_host_authentication_failed")(error));
  const state = await host.getAuthentication(PAUSED_INSTANCE);
  assert.equal(state.phase, "failed");
  assert.equal(JSON.stringify([state, String(error), (error as Error).message]).includes(CANARY), false);
  await host.dispose();
});

// ------------------------------------------------------------------------------------------------
//                Closing and Disposing a Resume
// ------------------------------------------------------------------------------------------------

test("close and dispose own a paused idle resume and close what it returns, freeing the slot", async (t) => {
  for (const shutdown of ["close", "dispose"] as const) {
    await t.test(shutdown, async (s) => {
      s.mock.timers.enable({ apis: ["setTimeout"] });
      const { provider, host } = await pausedHost({ idleTtlMs: 1_000, maxLiveSessions: 1 });
      const session = await openSession(provider, host, "resumed:1");
      s.mock.timers.tick(1_000);
      await release(provider, "close");
      await settle();
      const running = host.resumeSession("resumed:1").then((handle) => handle.run("After parking.", { onRequest: async () => null }));
      running.catch(() => undefined);
      await release(provider, "record_save");
      await settle();
      assert.equal(isPending(provider, "resume"), true);
      const closing = settled(shutdown === "close" ? session.close() : host.dispose());
      await settle();
      assert.equal(closing.done, false, `${shutdown} must wait for the resume it does not yet own.`);
      await release(provider, "resume");
      await release(provider, "close");
      if (shutdown === "close") await release(provider, "record_delete");
      await assert.rejects(running, hostError("agent_host_session_closed"));
      await settle();
      assert.deepEqual([closing.done, isPending(provider, "turn"), totalLive(provider)], [true, false, 0]);
      if (shutdown === "close") {
        const other = await openSession(provider, host, "resumed:2");
        assert.equal(other.sessionId, "resumed:2");
        void other.close();
        await release(provider, "close");
        await release(provider, "record_delete");
        await host.dispose();
      }
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                Leftover Records
// ------------------------------------------------------------------------------------------------

function failingAfterBinding(fake: FakeAgentProvider): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      await session.close({ reason: "error" });
      throw new Error(`${CANARY} the harness failed after reporting its session.`);
    } } };
  } };
}

test("a record left by a failed rollback is fenced from resumeSession until the rollback's own retry succeeds", async () => {
  const fake = createFakeAgentProvider();
  const inner = createInMemoryAgentSessionStore();
  let deletes = 0;
  const store = { ...inner, delete: async (sessionId: string, owner: string) => {
    deletes += 1;
    if (deletes === 1) throw new Error("The store is briefly unavailable.");
    await inner.delete(sessionId, owner);
  } };
  const host = await createAgentHost({ drivers: [failingAfterBinding(fake)], instances: [fake.definition], store });
  const failure: unknown = await host.openSession({ instanceId: fake.definition.instanceId, cwd, sessionId: "leftover:1" }).catch((error: unknown) => error);
  assert.ok(failure instanceof AgentHostCleanupError);
  assert.ok(await inner.load("leftover:1"));
  await assert.rejects(host.resumeSession("leftover:1"), hostError("agent_host_session_unsettled"));
  assert.deepEqual(fake.snapshot().resumedSessionIds, []);
  await failure.retryCleanup();
  await assert.rejects(host.resumeSession("leftover:1"), hostError("agent_host_session_unknown"));
  await host.dispose();
});

// ------------------------------------------------------------------------------------------------
//                Request Settlement
// ------------------------------------------------------------------------------------------------

function cancelDispatch(fake: FakeAgentProvider, mode: "refused" | "thrown" | "unavailable"): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      return { ...session, startTurn(turnInput) {
        const execution = session.startTurn(turnInput);
        return { ...execution, resolveRequest: async () => {
          if (mode === "thrown") throw new Error(`${CANARY} the cancel transport failed.`);
          return { status: "rejected" as const, requestState: mode === "unavailable" ? "unavailable" as const : "pending" as const,
            error: { category: "provider" as const, code: "fake_cancel_refused", message: CANARY, recovery: { kind: "none" as const } } };
        } };
      } };
    } } };
  } };
}

test("a cancel dispatch that is refused after onRequest threw, or that throws, ends the turn natively as unsettled", { timeout: 5_000 }, async (t) => {
  for (const mode of ["refused", "thrown"] as const) {
    await t.test(mode, async () => {
      const fake = createFakeAgentProvider();
      const host = await createAgentHost({ drivers: [cancelDispatch(fake, mode)], instances: [fake.definition] });
      const session = await host.openSession({ instanceId: fake.definition.instanceId, cwd });
      const error: unknown = await session.run("Refuse the cancel.", {
        onRequest: async () => { throw new Error("The application could not decide."); },
      }).catch((caught: unknown) => caught);
      assert.ok(hostError("agent_host_request_unsettled")(error), String(error));
      assert.equal(String(error).includes(CANARY), false);
      const ended = fake.snapshot().interruptedTurnIds.length + Object.values(fake.snapshot().closeCounts).length;
      assert.ok(ended >= 1);
      await host.dispose();
    });
  }
});

test("a host cancel the harness reports unavailable, with the request never retired, ends the turn natively at the deadline", { timeout: 5_000 }, async () => {
  const fake = createFakeAgentProvider();
  const host = await createAgentHost({ drivers: [cancelDispatch(fake, "unavailable")], instances: [fake.definition], limits: { requestTimeoutMs: 20 } });
  const session = await host.openSession({ instanceId: fake.definition.instanceId, cwd });
  const error: unknown = await session.run("Let the cancel find nothing.").catch((caught: unknown) => caught);
  assert.ok(hostError("agent_host_request_unsettled")(error), String(error));
  assert.equal(fake.snapshot().interruptedTurnIds.length, 1);
  await host.dispose();
});
