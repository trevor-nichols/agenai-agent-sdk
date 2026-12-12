// ------------------------------------------------------------------------------------------------
//                instrumentedProviders.ts - Instrumented runtime providers and host test helpers
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";

import type {
  AgentProviderAuthentication,
  AgentProviderSession,
  MaterializedAgentProviderInstance,
} from "@agen-ai/agent-runtime";
import { createFakeAgentProvider, type FakeAgentProviderOptions } from "@agen-ai/agent-runtime/testing";

import {
  AgentHostCleanupError, AgentHostError, createAgentHost, type AgentHost, type AgentHostAuthenticationState, type AgentHostErrorCode,
  type CreateAgentHostInput,
} from "../../src/index.js";

export const cwd = "/workspace/agent-host";
export const sessionId = "review-round-3:session";
export const canary = "round-3-provider-secret-79e214";
export const requestTimeoutMs = 30;
export const settlementMarginMs = 400;
export const testOptions = { timeout: 5_000 };

type SupportedAuthentication = Extract<AgentProviderAuthentication, { kind: "supported" }>;

export function refusal(code: string) {
  return { category: "provider", code, message: canary, recovery: { kind: "retry" } } as const;
}

export function hostError(code: AgentHostErrorCode) {
  return (error: unknown) => error instanceof AgentHostError && error.code === code;
}

export function observe<Value>(promise: Promise<Value>) {
  let status: "pending" | "fulfilled" | "rejected" = "pending";
  const result = promise.then(
    (value) => { status = "fulfilled"; return { status, value } as const; },
    (error: unknown) => { status = "rejected"; return { status, error } as const; },
  );
  return { result, status: () => status };
}

export async function within<Value>(promise: Promise<Value>, ms: number, message: string): Promise<Value> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function setup(options: {
  fake?: FakeAgentProviderOptions;
  modify?: (instance: MaterializedAgentProviderInstance) => MaterializedAgentProviderInstance;
  host?: Pick<CreateAgentHostInput, "limits" | "store">;
} = {}) {
  const fake = createFakeAgentProvider(options.fake);
  const driver = {
    ...fake.driver,
    async materialize(definition: typeof fake.definition) {
      const instance = await fake.driver.materialize(definition);
      return options.modify?.(instance) ?? instance;
    },
  };
  const host = await createAgentHost({ drivers: [driver], instances: [fake.definition], ...options.host });
  const instanceId = fake.definition.instanceId;
  return { fake, host, instanceId, open: () => host.openSession({ instanceId, cwd, sessionId }) };
}

export function withSession(instance: MaterializedAgentProviderInstance, modify: (session: AgentProviderSession) => AgentProviderSession) {
  const adapter = instance.adapter;
  return { ...instance, adapter: { ...adapter, async createSession(input: Parameters<typeof adapter.createSession>[0]) {
    return modify(await adapter.createSession(input));
  } } };
}

export function withAuthentication(instance: MaterializedAgentProviderInstance, modify: (port: SupportedAuthentication) => SupportedAuthentication) {
  const { adapter } = instance;
  assert.equal(adapter.authentication.kind, "supported");
  return { ...instance, adapter: { ...adapter, authentication: modify(adapter.authentication) } };
}

export async function startTerminalLogin(host: AgentHost, instanceId: string) {
  const started = await host.startAuthentication(instanceId, { flow: "terminal" });
  assert.ok(started.flowId);
  for await (const state of host.watchAuthentication(instanceId)) {
    if (state.phase === "waiting" && state.flowId === started.flowId) {
      assert.equal(state.interaction?.kind, "terminal");
      return started.flowId;
    }
    assert.notEqual(state.phase, "failed", "The fixture must enter a native terminal login.");
  }
  throw new Error("The authentication watcher ended before the terminal login was waiting.");
}

/** The first state the host publishes that `ready` accepts; the host publishes a login read only after the runtime observed it. */
export async function published(host: AgentHost, instanceId: string, ready: (state: AgentHostAuthenticationState) => boolean) {
  for await (const state of host.watchAuthentication(instanceId)) if (ready(state)) return state;
  throw new Error("The authentication watcher ended before the expected state.");
}

// The fixture's signal is used only after the outcome under test has been recorded.
export async function waitForNativeAbort(signal: AbortSignal, fixtureCleanup: AbortSignal): Promise<boolean> {
  const stop = AbortSignal.any([signal, fixtureCleanup]);
  if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
  return signal.aborted;
}

export async function finishDisposal(host: AgentHost, disposal = observe(host.dispose()).result): Promise<void> {
  const outcome = await disposal;
  if (outcome.status === "fulfilled") return;
  assert.ok(outcome.error instanceof AgentHostCleanupError);
  await outcome.error.retryCleanup();
}
