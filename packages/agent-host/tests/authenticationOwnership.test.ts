// ------------------------------------------------------------------------------------------------
//                authenticationOwnership.test.ts - Login serialization, receipts and harness text isolation
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentInstanceId, type AgentError } from "@agen-ai/agent-protocol";
import { createAgentAuthenticationOutput, type AgentProviderAuthentication, type AgentProviderDriver } from "@agen-ai/agent-runtime";
import type { FakeAgentProvider } from "@agen-ai/agent-runtime/testing";

import { AgentHostError, type AgentHost, type AgentHostAuthenticationState } from "../src/index.js";
import { cwd, fakeHost, settle } from "./fixtures.js";

const KEYED = "fake:api-key";
const CANARY = "sk-canary-0123456789abcdef";
const hostError = (code: string) => (error: unknown) => error instanceof AgentHostError && error.code === code;
const refusal = (code: string): AgentError => ({ category: "provider", code, message: `The harness refused with ${CANARY}.`, recovery: { kind: "retry" } });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

type SupportedAuthentication = Extract<AgentProviderAuthentication, { kind: "supported" }>;

function withAuthentication(fake: FakeAgentProvider, change: (inner: SupportedAuthentication) => Partial<SupportedAuthentication>): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const inner = instance.adapter.authentication;
    if (inner.kind !== "supported") throw new Error("Expected a login port.");
    return { ...instance, adapter: { ...instance.adapter, authentication: { ...inner, ...change(inner) } } };
  } };
}

async function signInHost(change: (inner: SupportedAuthentication) => Partial<SupportedAuthentication>) {
  return fakeHost({
    fake: { authentication: { flows: ["device_code", "terminal"], requireCredentials: true } },
    driver: (fake) => withAuthentication(fake, change),
    instances: (fake) => [{ ...fake.definition, instanceId: parseAgentInstanceId(KEYED), driverConfiguration: { apiKey: "sk-owned-key" } }],
  });
}

async function untilPhase(host: AgentHost, phase: AgentHostAuthenticationState["phase"]) {
  const controller = new AbortController();
  const states: AgentHostAuthenticationState[] = [];
  for await (const state of host.watchAuthentication(KEYED, controller.signal)) {
    states.push(state);
    if (state.phase === phase) break;
  }
  controller.abort();
  return states;
}

// ------------------------------------------------------------------------------------------------
//                Serialization Through Native Settlement
// ------------------------------------------------------------------------------------------------

test("a new login waits until the previous login's native cancel settles, and sessions wait with it", async () => {
  const canceling = gate();
  const { fake, host } = await signInHost((inner) => ({ cancel: async (input) => { await canceling.opened; return inner.cancel(input); } }));
  const first = await host.startAuthentication(KEYED, { flow: "device_code" });
  await untilPhase(host, "waiting");
  const cancel = host.cancelAuthentication(KEYED, first.flowId!);
  await settle();
  const second = host.startAuthentication(KEYED, { flow: "device_code" });
  await settle();
  assert.equal(fake.snapshot().authentication.attempts.length, 1);
  await assert.rejects(host.openSession({ instanceId: KEYED, cwd }), hostError("agent_host_authentication_in_progress"));
  canceling.open();
  await cancel;
  const started = await second;
  assert.notEqual(started.flowId, first.flowId);
  assert.equal(fake.snapshot().authentication.attempts.length, 2);
  await host.dispose();
});

test("a login started while the harness is signing out keeps its own state after the sign-out settles", async () => {
  const signingOut = gate();
  const { host } = await signInHost((inner) => ({ signOut: async (input) => { await signingOut.opened; return inner.signOut!(input); } }));
  const signOut = host.signOut(KEYED);
  await settle();
  const starting = host.startAuthentication(KEYED, { flow: "device_code" });
  await settle();
  signingOut.open();
  await signOut;
  const started = await starting;
  await untilPhase(host, "waiting");
  const state = await host.getAuthentication(KEYED);
  assert.deepEqual([state.phase, state.flowId], ["waiting", started.flowId]);
  await host.dispose();
});

test("a cached session is not handed out again while its instance's sign-in is changing", async () => {
  const { host } = await signInHost(() => ({}));
  const session = await host.openSession({ instanceId: KEYED, cwd });
  await host.startAuthentication(KEYED, { flow: "device_code" });
  await assert.rejects(host.resumeSession(session.sessionId), hostError("agent_host_authentication_in_progress"));
  await host.dispose();
});

// ------------------------------------------------------------------------------------------------
//                Receipts and Harness Text
// ------------------------------------------------------------------------------------------------

test("a refused sign-out or login input is failed, a refused cancel publishes no terminal phase, and no harness message reaches host state", async (t) => {
  const cases = [
    ["sign-out", "failed", (): Partial<SupportedAuthentication> => ({ signOut: async () => ({ status: "failed", error: refusal("fake_sign_out_refused") }) }),
      async (host: AgentHost) => host.signOut(KEYED)],
    ["cancel", "waiting", (): Partial<SupportedAuthentication> => {
      let refused = false;
      return { cancel: async () => {
        if (refused) return { status: "canceled" };
        refused = true;
        return { status: "failed", error: refusal("fake_cancel_refused") };
      } };
    },
      async (host: AgentHost) => {
        const started = await host.startAuthentication(KEYED, { flow: "device_code" });
        await untilPhase(host, "waiting");
        return host.cancelAuthentication(KEYED, started.flowId!);
      }],
    ["login input", "failed", (): Partial<SupportedAuthentication> => ({ respond: async () => ({ status: "failed", error: refusal("fake_input_refused") }) }),
      async (host: AgentHost) => {
        const started = await host.startAuthentication(KEYED, { flow: "terminal" });
        await untilPhase(host, "waiting");
        return host.respondToAuthentication(KEYED, { flowId: started.flowId!, input: { kind: "terminal", data: "123456\n" } });
      }],
  ] as const;
  for (const [name, phase, change, act] of cases) {
    await t.test(name, async () => {
      const { host } = await signInHost(change);
      await assert.rejects(act(host), hostError("agent_host_authentication_failed"));
      const state = await host.getAuthentication(KEYED);
      assert.equal(state.phase, phase, "A refused cancel leaves the login running natively, so its sign-in may still win.");
      assert.ok(state.error !== undefined);
      assert.notEqual(state.message, "Signed out.");
      assert.equal(JSON.stringify(state).includes(CANARY), false);
      await host.dispose();
    });
  }
});

test("a native login failure keeps its error code but none of the harness's own text", async () => {
  const { host } = await signInHost(() => ({
    async *start(input) {
      yield createAgentAuthenticationOutput({ attemptId: input.attemptId, status: "failed",
        occurredAt: new Date().toISOString(), error: refusal("fake_login_failed") });
    },
  }));
  await host.startAuthentication(KEYED, { flow: "device_code" });
  const states = await untilPhase(host, "failed");
  assert.equal(states.at(-1)?.error?.code, "fake_login_failed");
  assert.equal(JSON.stringify(states).includes(CANARY), false);
  await host.dispose();
});
