// ------------------------------------------------------------------------------------------------
//                fixtures.ts - Hosts over the runtime fake provider for agent-host tests
// ------------------------------------------------------------------------------------------------

import { parseAgentCapabilities, type AgentEvent, type AgentRequest, type AgentRequestResolution } from "@agen-ai/agent-protocol";
import type { AgentProviderDriver, AgentProviderInstanceDefinition, AgentProviderOutput } from "@agen-ai/agent-runtime";
import { createFakeAgentProvider, type FakeAgentProvider, type FakeAgentProviderOptions } from "@agen-ai/agent-runtime/testing";

import { createAgentHost, type AgentHost, type AgentHostLimits, type AgentSessionStore } from "../src/index.js";

export const cwd = "/workspace/agent-host";

export interface FakeHost {
  readonly fake: FakeAgentProvider;
  readonly host: AgentHost;
  readonly instanceId: string;
}

export async function fakeHost(options: Readonly<{
  fake?: FakeAgentProviderOptions;
  limits?: AgentHostLimits;
  store?: AgentSessionStore;
  driver?: (fake: FakeAgentProvider) => AgentProviderDriver;
  instances?: (fake: FakeAgentProvider) => readonly AgentProviderInstanceDefinition[];
}> = {}): Promise<FakeHost> {
  const fake = createFakeAgentProvider(options.fake);
  const host = await createAgentHost({
    drivers: [options.driver?.(fake) ?? fake.driver],
    instances: options.instances?.(fake) ?? [fake.definition],
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    ...(options.store === undefined ? {} : { store: options.store }),
  });
  return { fake, host, instanceId: fake.definition.instanceId };
}

/** The fake's default capabilities with selected parts replaced, for providers that lack a feature. */
export function fakeCapabilities(overrides: Readonly<Record<string, unknown>>) {
  return parseAgentCapabilities({ ...createFakeAgentProvider().capabilities, ...overrides });
}

export const approveOnce = async (request: AgentRequest): Promise<AgentRequestResolution> => {
  if (request.requestKind !== "approval") throw new TypeError("Expected the fake approval request.");
  return { requestKind: "approval", requestId: request.requestId, disposition: "selected", optionId: request.options[0]!.optionId };
};

export const eventTypes = (events: readonly AgentEvent[]) => events.map((event) =>
  event.type === "turn.state_changed" ? `${event.type}:${event.payload.state}` : event.type);

/** Wraps every turn's outputs so a test can see how far the host has read the provider. */
export function countingDriver(fake: FakeAgentProvider, pulled: { count: number }): AgentProviderDriver {
  return { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: { ...instance.adapter, async createSession(input) {
      const session = await instance.adapter.createSession(input);
      return { ...session, startTurn(turnInput) {
        const execution = session.startTurn(turnInput);
        return { ...execution, outputs: (async function* (): AsyncGenerator<AgentProviderOutput> {
          for await (const output of execution.outputs) {
            pulled.count += 1;
            yield output;
          }
        })() };
      } };
    } } };
  } };
}

export async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}
