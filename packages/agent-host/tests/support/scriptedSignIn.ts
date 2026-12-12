// ------------------------------------------------------------------------------------------------
//                scriptedSignIn.ts - Fake instances with scripted login, sign-in state and sign-out ports
// ------------------------------------------------------------------------------------------------

import { parseAgentInstanceId } from "@agen-ai/agent-protocol";
import {
  createAgentAuthenticationOutput,
  createAgentAuthenticationState,
  type AgentProviderAuthentication,
  type MaterializedAgentProviderInstance,
} from "@agen-ai/agent-runtime";

import type { AgentHost, AgentHostAuthenticationState, AgentHostLimits } from "../../src/index.js";
import { fakeHost } from "../fixtures.js";

export const SIGNED_IN = "fake:scripted-sign-in";

export type SupportedAuthentication = Extract<AgentProviderAuthentication, { kind: "supported" }>;

export function gate() {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { opened: promise, open: () => resolve() };
}

export function terminalPrompt(attemptId: string) {
  return createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status: "awaiting_user",
    interaction: { kind: "terminal", output: "Enter the code: ", outputOffset: 0, acceptsInput: true } });
}

export function loginProgress(attemptId: string, status: "completed" | "canceled" | "expired") {
  return createAgentAuthenticationOutput({ attemptId, occurredAt: new Date().toISOString(), status });
}

/** One host over the fake, with the instance's ports changed as `change` returns. */
export async function scriptedHost(change: (instance: MaterializedAgentProviderInstance, login: SupportedAuthentication)
  => MaterializedAgentProviderInstance, limits?: AgentHostLimits) {
  return fakeHost({
    fake: { authentication: { flows: ["device_code", "terminal"], requireCredentials: true } },
    ...(limits === undefined ? {} : { limits }),
    driver: (fake) => ({ ...fake.driver, async materialize(definition) {
      const instance = await fake.driver.materialize(definition);
      const login = instance.adapter.authentication;
      if (login.kind !== "supported") throw new Error("Expected a login port.");
      return change(instance, login);
    } }),
    instances: (fake) => [{ ...fake.definition, instanceId: parseAgentInstanceId(SIGNED_IN) }],
  });
}

/** Replaces the instance's login port members. */
export const withLogin = (members: (login: SupportedAuthentication) => Partial<SupportedAuthentication>) =>
  (instance: MaterializedAgentProviderInstance, login: SupportedAuthentication): MaterializedAgentProviderInstance =>
    ({ ...instance, adapter: { ...instance.adapter, authentication: { ...login, ...members(login) } } });

/**
 * A harness account the test scripts: each sign-in read reports the account as it stands when the read is entered and
 * then follows the next read step (hold it, or fail it); each sign-out follows the next sign-out step, and a terminal
 * login signs in once it takes typed input.
 */
export function scriptedAccount(initiallySignedIn = true) {
  let signedIn = initiallySignedIn;
  const typed = new Map<string, ReturnType<typeof gate>>();
  const typedFor = (attemptId: string) => typed.get(attemptId) ?? typed.set(attemptId, gate()).get(attemptId)!;
  const reads: Readonly<{ hold?: ReturnType<typeof gate>; fail?: true }>[] = [];
  const signOuts: Readonly<{ hold?: ReturnType<typeof gate>; status?: "accepted" }>[] = [];
  const state = () => createAgentAuthenticationState(signedIn
    ? { status: "authenticated", checkedAt: new Date().toISOString(), method: "harness_login", accountLabel: "scripted@example.com" }
    : { status: "unauthenticated", checkedAt: new Date().toISOString() });
  const change = (instance: MaterializedAgentProviderInstance, login: SupportedAuthentication): MaterializedAgentProviderInstance => ({
    ...withLogin(() => ({
      async *start({ attemptId }) {
        yield terminalPrompt(attemptId);
        await typedFor(attemptId).opened;
        yield loginProgress(attemptId, "completed");
      },
      async respond({ attemptId }) {
        signedIn = true;
        typedFor(attemptId).open();
        return { status: "completed" };
      },
      async signOut() {
        const step = signOuts.shift();
        await step?.hold?.opened;
        if (step?.status === "accepted") return { status: "accepted" };
        signedIn = false;
        return { status: "completed" };
      },
    }))(instance, login),
    authenticationState: { async read() {
      const read = state();
      const step = reads.shift();
      await step?.hold?.opened;
      if (step?.fail) throw new Error("The scripted sign-in read failed.");
      return read;
    } },
  });
  return { change, reads, signOuts };
}

/** Every state the instance publishes from now on, and a wait for the next one matching `match`. */
export function publishedStates(host: AgentHost) {
  const controller = new AbortController();
  const states: AgentHostAuthenticationState[] = [];
  const done = (async () => { for await (const state of host.watchAuthentication(SIGNED_IN, controller.signal)) states.push(state); })();
  return { states, stop: async () => { controller.abort(); await done; } };
}

export async function untilPhase(host: AgentHost, phase: AgentHostAuthenticationState["phase"]) {
  const controller = new AbortController();
  for await (const state of host.watchAuthentication(SIGNED_IN, controller.signal)) {
    if (state.phase === phase) break;
  }
  controller.abort();
}
