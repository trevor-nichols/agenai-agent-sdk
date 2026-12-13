// ------------------------------------------------------------------------------------------------
//                authentication.test.ts - Both authentication routes and the harness's own login flows
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentInstanceId } from "@agen-ai/agent-protocol";
import { FAKE_AGENT_ACCOUNT_LABEL } from "@agen-ai/agent-runtime/testing";

import { AgentHostError, type AgentHost, type AgentHostAuthenticationState } from "../src/index.js";
import { cwd, fakeHost, settle } from "./fixtures.js";

const API_KEY = "sk-agent-host-test-key";
const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;

async function signInHost(limits: Readonly<{ authenticationTimeoutMs?: number }> = {}) {
  return fakeHost({
    fake: { authentication: { flows: ["device_code", "terminal"], requireCredentials: true } },
    limits,
    instances: (fake) => [
      { ...fake.definition, instanceId: parseAgentInstanceId("fake:api-key"), driverConfiguration: { apiKey: API_KEY } },
      { ...fake.definition, instanceId: parseAgentInstanceId("fake:harness-login") },
    ],
  });
}

/** Collects every published state of one instance; `until` waits for the next state matching a phase. */
function recordStates(host: AgentHost, instanceId: string) {
  const controller = new AbortController();
  const states: AgentHostAuthenticationState[] = [];
  const waiters: { phase: string; resolve: (state: AgentHostAuthenticationState) => void }[] = [];
  let seen = 0;
  const done = (async () => {
    for await (const state of host.watchAuthentication(instanceId, controller.signal)) {
      states.push(state);
      for (const waiter of waiters.filter((candidate) => candidate.phase === state.phase)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        seen = states.length;
        waiter.resolve(state);
      }
    }
  })();
  return {
    states,
    until: (phase: string) => new Promise<AgentHostAuthenticationState>((resolve) => {
      const found = states.slice(seen).findIndex((state) => state.phase === phase);
      if (found < 0) return waiters.push({ phase, resolve });
      seen += found + 1;
      resolve(states[seen - 1]!);
    }),
    stop: async () => { controller.abort(); await done; },
  };
}

test("the API-key route is signed in at once, runs a turn and never carries the key in any state", async () => {
  const { host } = await signInHost();
  const recorder = recordStates(host, "fake:api-key");
  const state = await host.getAuthentication("fake:api-key");
  assert.deepEqual([state.account.status, state.account.method, state.phase, state.flows], ["authenticated", "api_key", "idle", ["device_code", "terminal"]]);
  const session = await host.openSession({ instanceId: "fake:api-key", cwd });
  assert.equal((await session.run("Use the key.", { onRequest: async () => null })).outcome, "completed");
  const flow = await host.startAuthentication("fake:api-key", { flow: "device_code" });
  await recorder.until("waiting");
  await host.cancelAuthentication("fake:api-key", flow.flowId!);
  await host.signOut("fake:api-key");
  await recorder.stop();
  const serialized = JSON.stringify([state, ...recorder.states]);
  assert.equal(serialized.includes(API_KEY), false);
  assert.equal((await host.getAuthentication("fake:api-key")).account.method, "api_key");
  await host.dispose();
});

test("a signed-out harness refuses sessions until its device-code login succeeds, and signs out natively", async () => {
  const { fake, host } = await signInHost();
  assert.equal((await host.getAuthentication("fake:harness-login")).account.status, "unauthenticated");
  await assert.rejects(host.openSession({ instanceId: "fake:harness-login", cwd }), (error: unknown) =>
    error instanceof AgentHostError && error.code === "agent_host_provider_failed"
    && error.failure?.category === "authentication" && error.failure.code === "fake_authentication_required");
  const recorder = recordStates(host, "fake:harness-login");
  const starting = await host.startAuthentication("fake:harness-login", { flow: "device_code" });
  assert.equal(starting.phase, "starting");
  const waiting = await recorder.until("waiting");
  assert.deepEqual(waiting.interaction, { kind: "device_code", verificationUrl: "https://fake.example/device",
    userCode: waiting.interaction?.kind === "device_code" ? waiting.interaction.userCode : "" });
  assert.equal((await host.startAuthentication("fake:harness-login", { flow: "device_code" })).flowId, starting.flowId);
  await assert.rejects(host.startAuthentication("fake:harness-login", { flow: "terminal" }), hostError("agent_host_authentication_in_progress"));
  await assert.rejects(host.openSession({ instanceId: "fake:harness-login", cwd }), hostError("agent_host_authentication_in_progress"));
  await assert.rejects(host.signOut("fake:harness-login"), hostError("agent_host_authentication_in_progress"));
  await assert.rejects(host.respondToAuthentication("fake:harness-login", { flowId: starting.flowId!, input: { kind: "terminal", data: "x" } }),
    hostError("agent_host_authentication_input_unsupported"));
  await assert.rejects(host.cancelAuthentication("fake:harness-login", "stale-flow"), hostError("agent_host_authentication_flow_unknown"));

  if (waiting.interaction?.kind !== "device_code") throw new Error("Expected a device code.");
  fake.authentication.approve(waiting.interaction.userCode);
  const succeeded = await recorder.until("succeeded");
  assert.deepEqual([succeeded.account.status, succeeded.account.method, succeeded.account.accountLabel],
    ["authenticated", "harness_login", FAKE_AGENT_ACCOUNT_LABEL]);
  await recorder.stop();
  assert.deepEqual(recorder.states.map((state) => state.phase), ["idle", "starting", "waiting", "verifying", "succeeded"]);
  const session = await host.openSession({ instanceId: "fake:harness-login", cwd });
  assert.equal((await session.run("Signed in.", { onRequest: async () => null })).outcome, "completed");

  const signedOut = await host.signOut("fake:harness-login");
  assert.deepEqual([signedOut.account.status, signedOut.phase], ["unauthenticated", "idle"]);
  assert.equal(fake.snapshot().authentication.signOutCount, 1);
  await host.dispose();
});

test("the terminal login relays its prompt, accepts the printed code and fails on a wrong one", async () => {
  const { host } = await signInHost();
  const attempt = async (answer: (code: string) => string, phase: "failed" | "succeeded") => {
    const recorder = recordStates(host, "fake:harness-login");
    const started = await host.startAuthentication("fake:harness-login", { flow: "terminal" });
    const waiting = await recorder.until("waiting");
    if (waiting.interaction?.kind !== "terminal" || !waiting.interaction.acceptsInput) throw new Error("Expected a terminal prompt.");
    const code = /code (\S+) to sign in/u.exec(waiting.interaction.output)![1]!;
    await host.respondToAuthentication("fake:harness-login", { flowId: started.flowId!, input: { kind: "terminal", data: `${answer(code)}\n` } });
    const ended = await recorder.until(phase);
    await recorder.stop();
    return ended;
  };
  const failed = await attempt(() => "WRONG-CODE", "failed");
  assert.equal(failed.error?.code, "fake_authentication_code_rejected");
  assert.equal((await host.getAuthentication("fake:harness-login")).account.status, "unauthenticated");
  assert.equal((await attempt((code) => code, "succeeded")).account.method, "harness_login");
  await host.dispose();
});

test("a canceled login ends canceled, cancels natively and leaves the sign-in state unchanged", async () => {
  const { fake, host } = await signInHost();
  await host.getAuthentication("fake:harness-login");
  const recorder = recordStates(host, "fake:harness-login");
  const started = await host.startAuthentication("fake:harness-login", { flow: "device_code" });
  await recorder.until("waiting");
  const canceled = await host.cancelAuthentication("fake:harness-login", started.flowId!);
  await recorder.stop();
  assert.deepEqual([canceled.phase, canceled.interaction, canceled.account.status], ["canceled", null, "unauthenticated"]);
  assert.deepEqual(fake.snapshot().authentication.cancels, [{ attemptId: started.flowId, reason: "user_requested" }]);
  await assert.rejects(host.respondToAuthentication("fake:harness-login", { flowId: started.flowId!, input: { kind: "terminal", data: "x" } }),
    hostError("agent_host_authentication_flow_unknown"));
  await host.dispose();
});

test("a login that outlives its timeout ends expired and is canceled natively", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { fake, host } = await signInHost({ authenticationTimeoutMs: 1_000 });
  const recorder = recordStates(host, "fake:harness-login");
  const started = await host.startAuthentication("fake:harness-login", { flow: "device_code" });
  await recorder.until("waiting");
  t.mock.timers.tick(1_000);
  await recorder.until("expired");
  await settle();
  await recorder.stop();
  assert.deepEqual(fake.snapshot().authentication.cancels, [{ attemptId: started.flowId, reason: "timeout" }]);
  await host.dispose();
});

test("disposing the host cancels an active login with reason shutdown", async () => {
  const { fake, host } = await signInHost();
  const recorder = recordStates(host, "fake:harness-login");
  const started = await host.startAuthentication("fake:harness-login", { flow: "device_code" });
  await recorder.until("waiting");
  await host.dispose();
  await recorder.stop();
  assert.equal(recorder.states.at(-1)?.phase, "canceled");
  assert.deepEqual(fake.snapshot().authentication.cancels, [{ attemptId: started.flowId, reason: "shutdown" }]);
});
