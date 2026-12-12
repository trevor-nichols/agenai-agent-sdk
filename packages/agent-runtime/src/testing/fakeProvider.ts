// ------------------------------------------------------------------------------------------------
//                fakeProvider.ts - Deterministic neutral provider fixture - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import {
  AGENT_ENVIRONMENT_DOMAINS,
  parseAgentEnvironmentSnapshot,
  parseAgentCapabilities,
  parseAgentInstanceId,
  parseAgentIsoDateTime,
  parseAgentItemId,
  parseAgentOperationId,
  parseAgentApprovalOptionId,
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentProviderKey,
  parseAgentRequestId,
  parseAgentRequestResolutionFor,
  parseAgentSessionId,
  parseAgentTurnId,
  type AgentCapabilities,
  type AgentCollaborationId,
  type AgentCollaborationRole,
  type AgentCollaborationStatus,
  type AgentEnvironmentDomain,
  type AgentEnvironmentId,
  type AgentEnvironmentSnapshot,
  type AgentInstanceId,
  type AgentIsoDateTime,
  type AgentProviderKey,
  type AgentRequest,
  type AgentRequestResolution,
  type AgentSessionBinding,
  type AgentSessionConfiguration,
  type AgentSessionId,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";

import { createAgentEventOutput } from "../outputs.js";
import type { AgentAccountQuotaPort } from "../accountQuota/types.js";
import type {
  AgentEnvironmentDiscoveryPort,
  AgentEnvironmentObservationPort,
} from "../environment/types.js";
import {
  defineAgentProviderDriver,
  type AgentProviderDriver,
  type AgentProviderInstanceDefinition,
} from "../providerDriver.js";
import { createAgentProviderReadiness } from "../readiness.js";
import type {
  AgentProviderAdapter,
  AgentProviderOperationResult,
  AgentProviderStartTurnInput,
  AgentProviderSession,
  AgentProviderSessionContext,
  AgentProviderSteerTurnInput,
  AgentTurnSteeringResult,
} from "../sessions.js";
import { throwIfAgentOperationAborted } from "../foundation.js";
import {
  createFakeAuthenticationHub,
  type FakeAgentAuthenticationControl,
  type FakeAgentAuthenticationOptions,
  type FakeAgentAuthenticationSnapshot,
  type FakeInstanceAuthentication,
  FakeAgentAuthenticationError,
} from "./fakeAuthentication.js";
import { FAKE_USAGE_VIEW, fakeConfigurationCatalog, fakeDependentConfigurationCatalog, fakeUsageObservation } from "./fakeCatalogs.js";

// ------------------------------------------------------------------------------------------------
//                Fixture Contracts
// ------------------------------------------------------------------------------------------------

export interface FakeAgentProviderOptions {
  readonly providerKey?: string;
  readonly instanceId?: string;
  readonly capabilities?: AgentCapabilities;
  readonly now?: () => string;
  readonly steeringResult?: AgentTurnSteeringResult;
  readonly accountQuota?: AgentAccountQuotaPort;
  /** Selectable fakes publish their session catalog before any session unless this is `false`. */
  readonly instanceConfiguration?: false;
  /** Offers per-model reasoning efforts and lists the model and effort selected at session opening. */
  readonly dependentOptions?: true;
  /** Real fake-harness sign-in; its flows replace the capabilities' authentication declaration. */
  readonly authentication?: FakeAgentAuthenticationOptions;
  /** Declares one authoritative per-turn view and reports 12 input and 4 output tokens each turn. */
  readonly tokenUsage?: true;
}

export type FakeAgentSteeringInput = Readonly<
  Omit<AgentProviderSteerTurnInput, "signal" | "onProviderExecutionStarted">
>;

export interface FakeAgentProviderSnapshot {
  readonly materializationCount: number;
  readonly instanceDisposeCount: number;
  readonly createdSessionIds: readonly AgentSessionId[];
  readonly resumedSessionIds: readonly AgentSessionId[];
  readonly branchedSessionIds: readonly AgentSessionId[];
  readonly turnIds: readonly AgentTurnId[];
  readonly resolutions: readonly AgentRequestResolution[];
  readonly interruptedTurnIds: readonly AgentTurnId[];
  readonly steeringInputs: readonly FakeAgentSteeringInput[];
  readonly configurationRevisions: readonly string[];
  readonly environmentReadIds: readonly string[];
  readonly environmentInvalidationIds: readonly string[];
  readonly closeCounts: Readonly<Record<string, number>>;
  readonly sessionConfigurations: Readonly<Record<string, AgentSessionConfiguration>>;
  readonly authentication: FakeAgentAuthenticationSnapshot;
}

export interface FakeAgentProvider {
  readonly driver: AgentProviderDriver;
  readonly definition: AgentProviderInstanceDefinition;
  readonly capabilities: AgentCapabilities;
  readonly authentication: FakeAgentAuthenticationControl;
  readonly snapshot: () => FakeAgentProviderSnapshot;
}

interface MutableFakeState {
  materializationCount: number;
  instanceDisposeCount: number;
  bindingSequence: number;
  readonly createdSessionIds: AgentSessionId[];
  readonly resumedSessionIds: AgentSessionId[];
  readonly branchedSessionIds: AgentSessionId[];
  readonly turnIds: AgentTurnId[];
  readonly resolutions: AgentRequestResolution[];
  readonly interruptedTurnIds: AgentTurnId[];
  readonly steeringInputs: FakeAgentSteeringInput[];
  readonly configurationRevisions: string[];
  readonly environmentReadIds: string[];
  readonly environmentInvalidationIds: string[];
  readonly closeCounts: Map<string, number>;
  readonly sessionConfigurations: Map<string, AgentSessionConfiguration>;
}

// ------------------------------------------------------------------------------------------------
//                Deterministic Events and Sessions
// ------------------------------------------------------------------------------------------------

function defaultCapabilities(providerKey: AgentProviderKey): AgentCapabilities {
  const input = {
    text: true,
    images: {
      kind: "supported",
      sourceKinds: ["url", "base64", "local_file"],
      mediaTypes: ["image/png", "image/jpeg", "image/webp"],
      maxImages: 6,
      maxBytesPerImage: 10 * 1024 * 1024,
      maxTotalBytes: 25 * 1024 * 1024,
      maxWidthPixels: 6_000,
      maxHeightPixels: 6_000,
      maxPixelsPerImage: 36_000_000,
      supportsImageOnly: true,
    },
    contentReferences: {
      kind: "supported",
      maxReferences: 16,
      arguments: true,
      textFormats: { prompt: "unrestricted", arguments: "unrestricted" },
    },
  } as const;
  return parseAgentCapabilities({
    protocolVersion: 14,
    providerKey,
    sessions: { create: true, resume: true, branch: { kind: "through_turn" } },
    turns: {
      structuredOutput: { kind: "unsupported" },
      interactionModes: ["default"],
      interrupt: true,
      steer: { kind: "supported", input },
    },
    requests: {
      approval: {
        kind: "supported", providerManagedRemembrance: false,
        modes: [{ persistence: "once", scopeKinds: ["exact_action"] }],
      },
      elicitation: {
        kind: "supported",
        fieldKinds: [
          "text",
          "single_select",
          "multi_select",
          "boolean",
          "confirmation",
        ],
        maxFields: 16,
        sensitiveFields: true,
      },
    },
    context: {
      usage: { kind: "unsupported" },
      compaction: { kind: "unsupported" },
    },
    tokenUsage: { kind: "unsupported" },
    input,
    output: {
      streaming: true,
      plans: true,
      fileChanges: "structured",
      artifactKinds: ["plan", "diff"],
    },
    configuration: {
      kind: "selectable",
      fieldKinds: [
        "boolean",
        "single_select",
        "bounded_integer",
        "bounded_text",
      ],
      maxFields: 100,
    },
    operations: {
      kind: "supported",
      operationKinds: [
        "session_control",
        "managed_content_invoke",
        "configuration_select",
        "integration_control",
        "collaboration_control",
        "resource_generate",
      ],
      fieldKinds: [
        "text",
        "boolean",
        "single_select",
        "multi_select",
        "integer",
      ],
      executionModes: ["immediate", "request_continuation", "durable_job"],
      maxOperations: 100,
      maxFieldsPerOperation: 16,
    },
    managedContent: {
      kind: "supported",
      contentKinds: ["skill", "rule", "prompt", "agent_definition"],
      maxEntries: 100,
    },
    integrations: {
      kind: "supported",
      integrationKinds: ["mcp"],
      maxIntegrations: 32,
      maxServersPerIntegration: 32,
      maxToolsPerServer: 100,
      maxResourcesPerServer: 100,
    },
    environment: {
      instance: {
        kind: "read_and_watch",
        domains: [...AGENT_ENVIRONMENT_DOMAINS],
      },
      session: {
        kind: "read_and_watch",
        domains: [...AGENT_ENVIRONMENT_DOMAINS],
      },
    },
    collaboration: {
      kind: "supported",
      roles: ["delegate", "reviewer", "researcher", "specialist"],
      controlActions: ["spawn", "steer", "stop", "close", "inspect"],
      maxDepth: 8,
      maxChildrenPerNode: 16,
      maxActiveNodes: 64,
    },
    generatedResources: {
      kind: "supported",
      resourceKinds: ["image", "document", "archive"],
      maxResourcesPerTurn: 16,
      maxBytesPerResource: 25 * 1024 * 1024,
    },
    authentication: { kind: "unsupported" },
    versionReporting: true,
  });
}

function sessionBinding(
  state: MutableFakeState,
  sessionId: AgentSessionId,
): AgentSessionBinding {
  state.bindingSequence += 1;
  return {
    conversationId: parseAgentProviderConversationId(
      `fake-conversation:${sessionId}:${state.bindingSequence}`,
    ),
    historyAnchor: parseAgentProviderHistoryAnchor(
      `fake-history:${sessionId}:${state.bindingSequence}`,
    ),
  };
}

function eventBase(
  sessionId: AgentSessionId,
  turnId: AgentTurnId,
  occurredAt: AgentIsoDateTime,
) {
  return { protocolVersion: 14 as const, sessionId, turnId, occurredAt };
}

function fakeEnvironmentSnapshot(
  environmentId: string,
): AgentEnvironmentSnapshot {
  return parseAgentEnvironmentSnapshot({
    schemaVersion: 1,
    environmentId,
    revision: 1,
    content: { kind: "unavailable", reasons: ["transient_failure"] },
    commands: { kind: "unavailable", reasons: ["transient_failure"] },
    extensions: { kind: "unavailable", reasons: ["transient_failure"] },
    integrations: { kind: "unavailable", reasons: ["transient_failure"] },
  });
}

function fakeDiscoveryEnvironment(
  state: MutableFakeState,
  capability: AgentCapabilities["environment"]["instance"],
): AgentEnvironmentDiscoveryPort {
  if (capability.kind === "unsupported") return { kind: "unsupported" };
  const domains: readonly AgentEnvironmentDomain[] = Object.freeze([
    ...capability.domains,
  ]);
  const readEnvironment = async ({ signal, environmentId }: {
    readonly signal: AbortSignal;
    readonly environmentId: string;
  }) => {
    throwIfAgentOperationAborted(signal);
    state.environmentReadIds.push(environmentId);
    return fakeEnvironmentSnapshot(environmentId);
  };
  const watchEnvironment = async function* ({ signal, environmentId }: {
    readonly signal: AbortSignal;
    readonly environmentId: AgentEnvironmentId;
  }) {
    throwIfAgentOperationAborted(signal);
    state.environmentInvalidationIds.push(environmentId);
    yield { environmentId, domains: ["content"] as const };
  };
  if (capability.kind === "read") {
    return {
      kind: "read",
      domains,
      readEnvironment,
    };
  }
  return {
    kind: "read_and_watch",
    domains,
    readEnvironment,
    watchEnvironment,
  };
}

function fakeObservationEnvironment(
  state: MutableFakeState,
  capability: AgentCapabilities["environment"]["session"],
): AgentEnvironmentObservationPort {
  if (capability.kind === "unsupported") return { kind: "unsupported" };
  const domains: readonly AgentEnvironmentDomain[] = Object.freeze([
    ...capability.domains,
  ]);
  const readEnvironment = async ({ signal, environmentId }: {
    readonly signal: AbortSignal;
    readonly environmentId: string;
  }) => {
    throwIfAgentOperationAborted(signal);
    state.environmentReadIds.push(environmentId);
    return fakeEnvironmentSnapshot(environmentId);
  };
  const watchEnvironment = async function* ({ signal, environmentId }: {
    readonly signal: AbortSignal;
    readonly environmentId: AgentEnvironmentId;
  }) {
    throwIfAgentOperationAborted(signal);
    state.environmentInvalidationIds.push(environmentId);
    yield { environmentId, domains: ["content"] as const };
  };
  if (capability.kind === "read") {
    return {
      kind: "read",
      domains,
      readEnvironment,
    };
  }
  return {
    kind: "read_and_watch",
    domains,
    readEnvironment,
    watchEnvironment,
  };
}

function requestForTurn(turnId: AgentTurnId): AgentRequest {
  return {
    requestKind: "approval",
    requestId: parseAgentRequestId(`fake-request:${turnId}`),
    prompt: "Approve the deterministic fake operation?",
    subject: {
      kind: "other",
      title: "Fake provider operation",
      itemId: parseAgentItemId(`fake-item:${turnId}`),
    },
    options: [
      {
        optionId: parseAgentApprovalOptionId("approval:allow-once"),
        label: "Allow once",
        decision: "approved",
        consequence: { kind: 'scoped', persistence: "once", scope: { kind: "exact_action" } },
      },
      {
        optionId: parseAgentApprovalOptionId("approval:deny-once"),
        label: "Deny",
        decision: "denied",
        consequence: { kind: 'scoped', persistence: "once", scope: { kind: "exact_action" } },
      },
    ],
  };
}

function completedResult(
  outputs: readonly ReturnType<typeof createAgentEventOutput>[] = [],
): AgentProviderOperationResult {
  return Object.freeze({
    status: "completed" as const,
    outputs: Object.freeze(outputs),
  });
}

function fakeSession(input: {
  readonly state: MutableFakeState;
  readonly capabilities: AgentCapabilities;
  readonly context: AgentProviderSessionContext;
  readonly binding: AgentSessionBinding;
  readonly now: () => AgentIsoDateTime;
  readonly steeringResult: AgentTurnSteeringResult;
  readonly reportsUsage: boolean;
  readonly configurationCatalog: typeof fakeDependentConfigurationCatalog;
}): AgentProviderSession {
  const pendingRequests = new Map<
    string,
    { request: AgentRequest; turnId: AgentTurnId; release: () => void }
  >();
  const collaborationNodes = new Map<string, {
    readonly collaborationId: AgentCollaborationId;
    readonly rootCollaborationId: AgentCollaborationId;
    readonly parentCollaborationId?: AgentCollaborationId;
    readonly role: AgentCollaborationRole;
    readonly title: string;
    readonly status: AgentCollaborationStatus;
    readonly objective: string;
    readonly usage: Readonly<{ kind: "unavailable" }>;
    readonly outcome?: Readonly<
      { kind: "canceled"; reason: "user_requested" | "timeout" | "shutdown" | "superseded" | "other" }
    >;
    readonly createdAt: AgentIsoDateTime;
    readonly updatedAt: AgentIsoDateTime;
    readonly terminalAt?: AgentIsoDateTime;
    readonly closedAt?: AgentIsoDateTime;
  }>();
  const nextCollaborationObservedAt = (
    previous: AgentIsoDateTime,
  ): AgentIsoDateTime => {
    const observed = input.now();
    return Date.parse(observed) > Date.parse(previous)
      ? observed
      : parseAgentIsoDateTime(
          new Date(Date.parse(previous) + 1).toISOString(),
        );
  };
  let closed = false;

  const interruptedTurns = new Set<AgentTurnId>();
  const outputTurn = async function* (turnInput: AgentProviderStartTurnInput) {
    throwIfAgentOperationAborted(turnInput.signal);
    input.state.turnIds.push(turnInput.turnId);
    const occurredAt = input.now();
    yield createAgentEventOutput({
      ...eventBase(input.context.sessionId, turnInput.turnId, occurredAt),
      type: "turn.started",
      payload: { message: "Fake provider turn started." },
    });
    if (interruptedTurns.has(turnInput.turnId)) {
      yield createAgentEventOutput({ ...eventBase(input.context.sessionId, turnInput.turnId, input.now()),
        type: "turn.completed", payload: { structuredOutput: { kind: "not_requested" }, outcome: "canceled", reason: "Fake provider interrupted." } });
      return;
    }
    yield createAgentEventOutput({
      ...eventBase(input.context.sessionId, turnInput.turnId, occurredAt),
      type: "item.started",
      payload: {
        itemId: parseAgentItemId(`fake-item:${turnInput.turnId}`),
        itemKind: "assistant_message",
        status: "in_progress",
      },
    });
    if (input.capabilities.output.streaming) {
      yield createAgentEventOutput({
        ...eventBase(input.context.sessionId, turnInput.turnId, occurredAt),
        type: "content.delta",
        payload: {
          itemId: `fake-item:${turnInput.turnId}`,
          streamKind: "assistant_text",
          delta: "Deterministic fake output.",
        },
      });
    }
    if (input.reportsUsage) {
      yield createAgentEventOutput({
        ...eventBase(input.context.sessionId, turnInput.turnId, occurredAt),
        type: "usage.observed",
        payload: fakeUsageObservation(turnInput.turnId),
      });
    }

    if (input.capabilities.requests.approval.kind === "supported") {
      const request = requestForTurn(turnInput.turnId);
      let release!: () => void;
      const answered = new Promise<void>((resolve) => { release = resolve; });
      pendingRequests.set(request.requestId, { request, turnId: turnInput.turnId, release });
      const aborted = () => release();
      turnInput.signal?.addEventListener("abort", aborted, { once: true });
      yield createAgentEventOutput({
        ...eventBase(input.context.sessionId, turnInput.turnId, occurredAt),
        type: "request.opened",
        payload: { request },
      });
      yield createAgentEventOutput({
        ...eventBase(input.context.sessionId, turnInput.turnId, occurredAt),
        type: "turn.state_changed",
        payload: { state: "waiting_for_request", requestId: request.requestId },
      });
      try {
        if (!turnInput.signal?.aborted) await answered;
        throwIfAgentOperationAborted(turnInput.signal);
        if (closed) return;
      } finally {
        turnInput.signal?.removeEventListener("abort", aborted);
        pendingRequests.delete(request.requestId);
      }
      yield createAgentEventOutput({ ...eventBase(input.context.sessionId, turnInput.turnId, input.now()),
        type: "turn.state_changed", payload: { state: "running" } });
    }

    yield createAgentEventOutput({
      ...eventBase(input.context.sessionId, turnInput.turnId, occurredAt),
      type: "turn.completed",
      payload: { structuredOutput: { kind: "not_requested" }, outcome: interruptedTurns.has(turnInput.turnId) ? "canceled" : "completed", reason: "Fake provider completed." },
    });
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const pending of pendingRequests.values()) pending.release();
    input.state.closeCounts.set(
      input.context.sessionId,
      (input.state.closeCounts.get(input.context.sessionId) ?? 0) + 1,
    );
  };

  return {
    binding: input.binding,
    startTurn(turnInput) {
      return {
        turnId: turnInput.turnId,
        outputs: outputTurn(turnInput),
        async resolveRequest(requestInput) {
          throwIfAgentOperationAborted(requestInput.signal);
          const pending = pendingRequests.get(requestInput.resolution.requestId);
          if (!pending || pending.turnId !== turnInput.turnId) throw new TypeError("Fake provider has no matching pending request.");
          const resolution = parseAgentRequestResolutionFor(pending.request, requestInput.resolution);
          input.state.resolutions.push(resolution);
          pendingRequests.delete(resolution.requestId);
          pending.release();
          return { status: "delivered" };
        },
      };
    },
    interruption: input.capabilities.turns.interrupt
      ? {
          kind: "supported",
          interruptTurn: async (interruptionInput) => {
            throwIfAgentOperationAborted(interruptionInput.signal);
            input.state.interruptedTurnIds.push(interruptionInput.turnId);
            interruptedTurns.add(interruptionInput.turnId);
            for (const [requestId, pending] of pendingRequests) {
              if (pending.turnId === interruptionInput.turnId) {
                pendingRequests.delete(requestId);
                pending.release();
              }
            }
            return { status: "accepted" };
          },
        }
      : { kind: "unsupported" },
    steering:
      input.capabilities.turns.steer.kind === "supported"
        ? {
            kind: "supported",
            steerTurn: async (steeringInput) => {
              throwIfAgentOperationAborted(steeringInput.signal);
              input.state.steeringInputs.push(
                Object.freeze({
                  turnId: steeringInput.turnId,
                  parts: Object.freeze([...steeringInput.parts]),
                  ...(steeringInput.summary === undefined
                    ? {}
                    : { summary: steeringInput.summary }),
                }),
              );
              return input.steeringResult;
            },
          }
        : { kind: "unsupported" },
    configuration:
      input.capabilities.configuration.kind === "selectable"
        ? {
            kind: "selectable",
            listConfiguration: async (listInput = {}) => {
              throwIfAgentOperationAborted(listInput.signal);
              return input.configurationCatalog(input.context.configuration);
            },
            applyConfigurationSelection: async (configurationInput) => {
              throwIfAgentOperationAborted(configurationInput.signal);
              configurationInput.onProviderExecutionStarted?.();
              input.state.configurationRevisions.push(
                `${configurationInput.selection.expectedCatalogRevision}:${configurationInput.selection.key}`,
              );
              return completedResult();
            },
          }
        : { kind: "managed" },
    operations:
      input.capabilities.operations.kind === "supported"
        ? {
            kind: "supported",
            listOperations: async (listInput = {}) => {
              throwIfAgentOperationAborted(listInput.signal);
              return {
                revision: 1,
                operations: [{
                  operationId: parseAgentOperationId("fake.session.reset"),
                  revision: 1,
                  kind: "session_control",
                  title: "Reset fake session",
                  context: "session",
                  timing: "idle_session",
                  executionMode: "immediate",
                  fields: [],
                  confirmation: "required",
                  idempotency: "required",
                  resultKind: "none",
                }],
              };
            },
            invokeOperation: async (operationInput) => {
              throwIfAgentOperationAborted(operationInput.signal);
              operationInput.onProviderExecutionStarted?.();
              return {
                invocationId: operationInput.invocation.invocationId,
                status: "completed",
              };
            },
          }
        : { kind: "unsupported" },
    managedContent:
      input.capabilities.managedContent.kind === "supported"
        ? {
            kind: "supported",
            listManagedContent: async (listInput = {}) => {
              throwIfAgentOperationAborted(listInput.signal);
              return { revision: 1, entries: [] };
            },
          }
        : { kind: "unsupported" },
    environment: fakeObservationEnvironment(
      input.state,
      input.capabilities.environment.session,
    ),
    collaboration:
      input.capabilities.collaboration.kind === "supported"
        ? {
            kind: "supported",
            spawnCollaboration: async (collaborationInput) => {
              throwIfAgentOperationAborted(collaborationInput.signal);
              collaborationInput.onProviderExecutionStarted?.();
              const parent = collaborationInput.spawn.parentCollaborationId === undefined
                ? undefined
                : collaborationNodes.get(
                    collaborationInput.spawn.parentCollaborationId,
                  );
              const now = nextCollaborationObservedAt(
                collaborationInput.spawn.createdAt,
              );
              const node = {
                collaborationId: collaborationInput.spawn.collaborationId,
                rootCollaborationId:
                  parent?.rootCollaborationId
                  ?? collaborationInput.spawn.collaborationId,
                ...(collaborationInput.spawn.parentCollaborationId === undefined
                  ? {}
                  : {
                      parentCollaborationId:
                        collaborationInput.spawn.parentCollaborationId,
                    }),
                role: collaborationInput.spawn.role,
                title: collaborationInput.spawn.title,
                status: "running" as const,
                objective: collaborationInput.spawn.objective,
                usage: { kind: "unavailable" as const },
                createdAt: collaborationInput.spawn.createdAt,
                updatedAt: now,
              };
              collaborationNodes.set(node.collaborationId, node);
              return node;
            },
            controlCollaboration: async (collaborationInput) => {
              throwIfAgentOperationAborted(collaborationInput.signal);
              collaborationInput.onProviderExecutionStarted?.();
              const previous = collaborationNodes.get(
                collaborationInput.control.collaborationId,
              );
              if (previous === undefined) {
                throw new TypeError("Fake collaboration does not exist.");
              }
              const now = nextCollaborationObservedAt(previous.updatedAt);
              const node = {
                ...previous,
                updatedAt: now,
                ...(collaborationInput.control.action === "stop"
                  ? {
                      status: "canceled" as const,
                      terminalAt: previous.terminalAt ?? now,
                      outcome: {
                        kind: "canceled" as const,
                        reason: collaborationInput.control.reason,
                      },
                    }
                  : collaborationInput.control.action === "close"
                    ? { closedAt: previous.closedAt ?? now }
                    : {}),
              };
              collaborationNodes.set(node.collaborationId, node);
              return node;
            },
          }
        : { kind: "unsupported" },
    generatedResources:
      input.capabilities.generatedResources.kind === "supported"
        ? {
            kind: "supported",
            getGeneratedResource: async (resourceInput) => {
              throwIfAgentOperationAborted(resourceInput.signal);
              return {
                descriptor: {
                  resourceId: resourceInput.resourceId,
                  kind: "image",
                  status: "pending",
                  displayName: "Fake generated resource",
                  producer: {
                    kind: "session",
                    sessionId: input.context.sessionId,
                  },
                  createdAt: input.now(),
                },
              };
            },
          }
        : { kind: "unsupported" },
    close,
  };
}

function fakeAdapter(input: {
  readonly state: MutableFakeState;
  readonly capabilities: AgentCapabilities;
  readonly now: () => AgentIsoDateTime;
  readonly steeringResult: AgentTurnSteeringResult;
  readonly reportsUsage: boolean;
  readonly authentication: FakeInstanceAuthentication | undefined;
  readonly configurationCatalog: typeof fakeDependentConfigurationCatalog;
}): AgentProviderAdapter {
  const open = (
    context: AgentProviderSessionContext,
    binding: AgentSessionBinding,
  ): AgentProviderSession => {
    input.state.sessionConfigurations.set(context.sessionId, context.configuration);
    return fakeSession({ ...input, context, binding });
  };

  return {
    createSession(createInput) {
      throwIfAgentOperationAborted(createInput.signal);
      input.authentication?.assertSignedIn();
      input.state.createdSessionIds.push(createInput.sessionId);
      const binding = sessionBinding(input.state, createInput.sessionId);
      createInput.onBindingCreated(binding);
      return open(createInput, binding);
    },
    resumption: input.capabilities.sessions.resume
      ? {
          kind: "supported",
          resumeSession(resumeInput) {
            throwIfAgentOperationAborted(resumeInput.signal);
            input.authentication?.assertSignedIn();
            input.state.resumedSessionIds.push(resumeInput.sessionId);
            return open(resumeInput, resumeInput.binding);
          },
        }
      : { kind: "unsupported" },
    branching:
      input.capabilities.sessions.branch.kind === "through_turn"
        ? {
            kind: "through_turn",
            branchSession(branchInput) {
              throwIfAgentOperationAborted(branchInput.signal);
              input.authentication?.assertSignedIn();
              input.state.branchedSessionIds.push(branchInput.sessionId);
              const binding = sessionBinding(
                input.state,
                branchInput.sessionId,
              );
              branchInput.onBindingCreated(binding);
              return open(branchInput, binding);
            },
          }
        : { kind: "unsupported" },
    authentication: input.authentication?.adapter ?? (
      input.capabilities.authentication.kind === "supported"
        ? {
            kind: "supported",
            start: async function* () {
              return;
            },
            cancel: async () => completedResult(),
          }
        : { kind: "unsupported" }),
  };
}

// ------------------------------------------------------------------------------------------------
//                Fixture Construction
// ------------------------------------------------------------------------------------------------

export function createFakeAgentProvider(
  options: FakeAgentProviderOptions = {},
): FakeAgentProvider {
  const providerKey = parseAgentProviderKey(
    options.providerKey ?? "fake-provider",
  );
  const instanceId = parseAgentInstanceId(
    options.instanceId ?? "fake-instance:primary",
  );
  const baseCapabilities = options.capabilities ?? defaultCapabilities(providerKey);
  const declaredCapabilities = options.tokenUsage === undefined
    ? baseCapabilities
    : {
        ...baseCapabilities,
        tokenUsage: {
          kind: "supported" as const,
          views: [{ view: FAKE_USAGE_VIEW, scopeKind: "turn", reportedCounters: ["inputTokens", "outputTokens"], attribution: ["model"] }],
        },
      };
  const capabilities = parseAgentCapabilities(options.authentication === undefined
    ? declaredCapabilities
    : {
        ...declaredCapabilities,
        authentication: options.authentication.flows.length === 0
          ? { kind: "unsupported" }
          : { kind: "supported", flows: [...options.authentication.flows] },
      });
  if (capabilities.providerKey !== providerKey) {
    throw new TypeError("Fake provider capabilities must match providerKey.");
  }
  const now = (): AgentIsoDateTime =>
    parseAgentIsoDateTime(options.now?.() ?? "2026-08-04T00:00:00.000Z");
  const steeringResult = options.steeringResult ??
    Object.freeze({ status: "delivered" as const });
  const configurationCatalog = options.dependentOptions === true ? fakeDependentConfigurationCatalog : fakeConfigurationCatalog;
  const state: MutableFakeState = {
    materializationCount: 0,
    instanceDisposeCount: 0,
    bindingSequence: 0,
    createdSessionIds: [],
    resumedSessionIds: [],
    branchedSessionIds: [],
    turnIds: [],
    resolutions: [],
    interruptedTurnIds: [],
    steeringInputs: [],
    configurationRevisions: [],
    environmentReadIds: [],
    environmentInvalidationIds: [],
    closeCounts: new Map(),
    sessionConfigurations: new Map(),
  };
  const authenticationHub = createFakeAuthenticationHub();

  const driver = defineAgentProviderDriver({
    providerKey,
    supportsMultipleInstances: true,
    parseConfiguration(input): Readonly<Record<string, unknown>> {
      if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new TypeError("Fake driver configuration must be an object.");
      }
      return Object.freeze({ ...input });
    },
    createInstance({ instanceId: createdInstanceId, configuration }) {
      state.materializationCount += 1;
      let disposed = false;
      const apiKey = typeof configuration.apiKey === "string" && configuration.apiKey.length > 0
        ? configuration.apiKey
        : undefined;
      const authentication = options.authentication === undefined
        ? undefined
        : authenticationHub.instance({ options: options.authentication, apiKey, now });
      return {
        instanceId: createdInstanceId,
        capabilities,
        adapter: fakeAdapter({ state, capabilities, now, steeringResult, authentication, configurationCatalog, reportsUsage: options.tokenUsage === true }),
        ...(capabilities.configuration.kind === "selectable" && options.instanceConfiguration !== false
          ? {
              configuration: {
                listConfiguration: async (listInput = {}) => {
                  throwIfAgentOperationAborted(listInput.signal);
                  return configurationCatalog();
                },
              },
            }
          : {}),
        ...(authentication === undefined ? {} : { authenticationState: authentication.state }),
        environment: fakeDiscoveryEnvironment(
          state,
          capabilities.environment.instance,
        ),
        accountQuota: options.accountQuota ?? { kind: "unsupported" },
        checkReadiness: () =>
          options.authentication?.requireCredentials && !authentication?.signedIn()
            ? createAgentProviderReadiness({
                status: "missing_credentials",
                checkedAt: now(),
                version: "1.0.0-fake",
                reason: new FakeAgentAuthenticationError().agentError,
                diagnostics: { deterministic: true },
              })
            : createAgentProviderReadiness({
                status: "ready",
                checkedAt: now(),
                version: "1.0.0-fake",
                diagnostics: { deterministic: true },
              }),
        dispose: async () => {
          if (disposed) return;
          disposed = true;
          state.instanceDisposeCount += 1;
        },
      };
    },
  });

  return Object.freeze({
    driver,
    definition: Object.freeze({
      providerKey,
      instanceId,
      driverConfiguration: Object.freeze({}),
    }),
    capabilities,
    authentication: authenticationHub.control,
    snapshot: () =>
      Object.freeze({
        materializationCount: state.materializationCount,
        instanceDisposeCount: state.instanceDisposeCount,
        createdSessionIds: Object.freeze([...state.createdSessionIds]),
        resumedSessionIds: Object.freeze([...state.resumedSessionIds]),
        branchedSessionIds: Object.freeze([...state.branchedSessionIds]),
        turnIds: Object.freeze([...state.turnIds]),
        resolutions: Object.freeze([...state.resolutions]),
        interruptedTurnIds: Object.freeze([...state.interruptedTurnIds]),
        steeringInputs: Object.freeze([...state.steeringInputs]),
        configurationRevisions: Object.freeze([
          ...state.configurationRevisions,
        ]),
        environmentReadIds: Object.freeze([...state.environmentReadIds]),
        environmentInvalidationIds: Object.freeze([
          ...state.environmentInvalidationIds,
        ]),
        closeCounts: Object.freeze(Object.fromEntries(state.closeCounts)),
        sessionConfigurations: Object.freeze(Object.fromEntries(state.sessionConfigurations)),
        authentication: authenticationHub.snapshot(),
      }),
  });
}

export function createFakeAgentSessionId(value: string): AgentSessionId {
  return parseAgentSessionId(value);
}

export function createFakeAgentTurnId(value: string): AgentTurnId {
  return parseAgentTurnId(value);
}

export function createFakeAgentInstanceId(value: string): AgentInstanceId {
  return parseAgentInstanceId(value);
}
