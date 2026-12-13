// ------------------------------------------------------------------------------------------------
//                lateOperationOutput.ts - A scripted compaction on each validated route - Dependencies: fake provider, usage fixtures
// ------------------------------------------------------------------------------------------------

import {
  parseAgentCapabilities, parseAgentConfigurationRevisionId, parseAgentItemId, parseAgentOperationId,
  parseAgentOperationInvocationId, parseAgentProviderKey, parseAgentSessionId, parseAgentTurnId, type AgentSessionId, type AgentTurnId,
} from "@agen-ai/agent-protocol";

import {
  AgentProviderContractError, createAgentEventOutput, createAgentProviderRegistry, isAgentRuntimeDeliveryRefusal,
  validateAgentProviderAdapter, type AgentCreateSessionInput, type AgentProviderAdapter, type AgentProviderDriver,
  type AgentProviderOutput, type AgentProviderSession, type AgentProviderSessionContext, type AgentProviderStartTurnInput,
  type AgentProviderTurnExecution,
} from "../../src/index.js";
import { createFakeAgentProvider } from "../../src/testing/index.js";
import { supported as interactionSupport } from "./sessionInteractions.js";
import { snapshot, tokens } from "./tokenUsage.js";
import { usageCapabilities } from "./tokenUsageSession.js";

/** `raw` validates a materialized instance's adapter directly, as a host without the registry does. */
export const ROUTES = ["raw", "registry", "registry with reporter"] as const;
export type Route = (typeof ROUTES)[number];
export type OperationInput = Parameters<Extract<AgentProviderSession["operations"], { kind: "supported" }>["invokeOperation"]>[0];

export const compactionCapabilities = parseAgentCapabilities({
  ...usageCapabilities,
  context: { usage: { kind: "unsupported" }, compaction: { kind: "supported", triggers: ["manual"], sameSessionContinuation: true } },
});

/**
 * Opens one route over the fake, with each session's operation replaced by `invoke`. With `failSelection`, a configuration
 * selection reports its execution start and then fails, which leaves the session unusable; `startTurn` replaces the turn,
 * `interactions` declares session interaction support, and `onClose` runs as the provider's close is called.
 */
export async function openRoute(route: Route, invoke: (input: OperationInput, context: AgentProviderSessionContext) => Promise<unknown>,
  options: Readonly<{
    failSelection?: boolean;
    startTurn?: (input: AgentProviderStartTurnInput, context: AgentProviderSessionContext) => AgentProviderTurnExecution;
    interactions?: boolean;
    onClose?: () => void;
    providerKey?: string;
  }> = {}) {
  const providerKey = parseAgentProviderKey(options.providerKey ?? compactionCapabilities.providerKey);
  const fake = createFakeAgentProvider({ providerKey, capabilities: { ...compactionCapabilities, providerKey } });
  const reports: string[] = [];
  const provider = (adapter: AgentProviderAdapter): AgentProviderAdapter => ({ ...adapter,
    ...(options.interactions ? { sessionInteractions: interactionSupport } : {}),
    async createSession(input) {
      const session = await adapter.createSession(input);
      if (session.operations.kind !== "supported" || session.configuration.kind !== "selectable") throw new Error("The fake must offer both.");
      return { ...session, operations: { ...session.operations, invokeOperation: (operation) => invoke(operation, input) },
        ...(options.startTurn ? { startTurn: (turn: AgentProviderStartTurnInput) => options.startTurn!(turn, input) } : {}),
        close(closeInput: Parameters<AgentProviderSession["close"]>[0]) { options.onClose?.(); return session.close(closeInput); },
        ...(options.failSelection ? { configuration: { ...session.configuration, async applyConfigurationSelection(selection) {
          selection.onProviderExecutionStarted?.();
          throw new Error("The fake configuration failed after it started.");
        } } } : {}) } as AgentProviderSession;
    } });
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, adapter: provider(instance.adapter),
      ...(route === "registry with reporter" ? { reportApplicationCallbackFailure(field: string) { reports.push(field); } } : {}) };
  } };
  if (route === "raw") {
    const instance = await driver.materialize(fake.definition);
    return { providerKey: fake.definition.providerKey, reports, dispose: async () => { await instance.dispose(); },
      adapter: validateAgentProviderAdapter(parseAgentCapabilities(instance.capabilities), instance.adapter) };
  }
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  return { providerKey: fake.definition.providerKey, reports, dispose: async () => { await registry.dispose(); },
    adapter: registry.requireInstance(fake.definition.instanceId).adapter };
}

export const sessionInput = (id: string, overrides: Partial<AgentCreateSessionInput> = {}): AgentCreateSessionInput => ({
  sessionId: parseAgentSessionId(id), workingDirectory: "/host/workspace",
  configuration: { kind: "selected", revision: parseAgentConfigurationRevisionId("configuration:1"), catalogRevision: 1, selections: [] },
  onBindingCreated: () => undefined, ...overrides,
});

/** The compaction outputs a provider publishes for one observation turn. */
export function compaction(sessionId: AgentSessionId, turnId: AgentTurnId, item = "compaction:item") {
  const envelope = { protocolVersion: 14 as const, sessionId, turnId, occurredAt: "2026-11-28T00:00:00.000Z" };
  const itemId = parseAgentItemId(item);
  const event = (type: string, payload: unknown) => createAgentEventOutput({ ...envelope, type, payload } as Parameters<typeof createAgentEventOutput>[0]);
  return {
    started: () => event("item.started", { itemId, itemKind: "context_compaction", status: "in_progress", title: "Compacting",
      details: { trigger: "manual" } }),
    completed: (status: "completed" | "canceled") => event("item.completed", { itemId, itemKind: "context_compaction", status,
      details: { trigger: "manual" } }),
    usage: (revision = 0) => event("usage.observed", snapshot("compaction-usage", revision, tokens(12 + revision, 3))),
    warning: (message: string) => event("runtime.warning", { code: "record_observation", message }),
  };
}

let invocations = 0;
/** The application's invocation of the fake reset, settled to its status or its error. */
export function invoke(session: AgentProviderSession, input: Pick<OperationInput, "onOutput" | "onProviderExecutionStarted" | "signal"> = {}) {
  if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
  invocations += 1;
  return Promise.resolve(session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId(`late:${invocations}`), operationId: parseAgentOperationId("fake.session.reset"),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId(`late:${invocations}`), ...input,
  })).then((result) => result.status, (error: unknown) => error);
}

/** Resolves once `signal` aborted, including when it already had. */
export const untilAborted = (signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
  if (signal?.aborted) resolve();
  else signal?.addEventListener("abort", () => { resolve(); }, { once: true });
});

export const RETURNED = "returned";
/** What a runtime callback gave the provider: `RETURNED`, or the runtime's refusal or the application's failure, by code. */
export async function outcomeOf(call: () => unknown): Promise<string> {
  try { await call(); return RETURNED; } catch (value) {
    const code = value instanceof AgentProviderContractError ? value.code : value instanceof Error ? value.name : String(value);
    return `${isAgentRuntimeDeliveryRefusal(value) ? "refused" : "failed"} ${code}`;
  }
}

/** Each output's event type, and an item's status. */
export const shapes = (outputs: readonly AgentProviderOutput[]) => outputs.map((output) => output.kind !== "event" ? output.kind
  : output.event.type === "item.started" || output.event.type === "item.completed"
    ? `${output.event.type} ${output.event.payload.status}` : output.event.type);
