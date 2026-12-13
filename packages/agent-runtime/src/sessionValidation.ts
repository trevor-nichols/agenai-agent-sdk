// ------------------------------------------------------------------------------------------------
//                sessionValidation.ts - Session lifecycle and operation enforcement - Dependencies: protocol, runtime contracts
// ------------------------------------------------------------------------------------------------

import {
  AGENT_COLLABORATION_GRAPH_LIMITS,
  AGENT_CONTENT_REFERENCES_MAX_LENGTH,
  findAgentContentReferenceTextIssue,
  matchesAgentSessionBinding,
  parseAgentCollaborationControlInput,
  parseAgentCollaborationSpawnInput,
  parseAgentConfigurationSelectionFor,
  parseAgentGeneratedResourceId,
  parseAgentOperationInvocation,
  parseAgentOperationInvocationFor,
  parseAgentSessionBinding,
  parseAgentTurnId,
  parseAgentTurnInputContent,
  parseAgentTurnInterruptionInput,
  parseAgentTurnRunInput,
  type AgentCapabilities,
  type AgentCollaborationNode,
  type AgentContextMeasurementScope,
  type AgentContextUsage,
  type AgentEvent,
  type AgentGeneratedResourceDescriptor,
  type AgentItemKind,
  type AgentItemStatus,
  type AgentOperationInputCapability,
  type AgentOperationInvocation,
  type AgentOperationResult,
  type AgentProviderKey,
  type AgentRequest,
  type AgentSessionBinding,
  type AgentSessionId,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";

import {
  createAgentArtifactCandidate,
  type AgentArtifactCandidate,
} from "./artifacts.js";
import { validateAgentEnvironmentObservationPort } from "./environment/validation.js";
import type { AgentApprovalPolicy } from "./approvalPolicy/types.js";
import { validateAgentSessionApprovalPolicy } from "./approvalPolicy/validation.js";
import {
  validateAgentCollaborationNodeForCapabilities,
  validateAgentConfigurationCatalogForCapabilities,
  validateAgentGeneratedResourceForCapabilities,
  validateAgentManagedContentCatalogForCapabilities,
  validateAgentOperationCatalogForCapabilities,
  validateAgentOperationResultForInvocation,
  validateAgentOperationResultTransition,
} from "./interactionValidation.js";
import {
  AgentProviderContractError,
  AgentProviderDelegatedOperationError,
  AgentProviderSessionCleanupError,
  throwAgentProviderContractError,
  type AgentProviderDelegatedOperation,
} from "./contractErrors.js";
import { createAgentHostBindingCleanupError, type AgentHostBindingLease } from "./hostBindings/lifetime.js";
import { associateAgentSessionCleanupError } from "./sessionCleanup.js";
import { hasExactOwnKeys } from "./internal/objectShape.js";
import {
  throwIfAgentOperationAborted,
  type MaybePromise,
} from "./foundation.js";
import {
  validateAgentProviderOperationResult,
  validateAgentProviderOutputForContext,
  type AgentProviderOutputValidationContext,
} from "./outputValidation.js";
import type { AgentProviderOutput } from "./outputs.js";
import type {
  AgentProviderApplyConfigurationSelectionInput,
  AgentProviderCloseSessionInput,
  AgentProviderControlCollaborationInput,
  AgentProviderGetGeneratedResourceInput,
  AgentProviderInterruptTurnInput,
  AgentProviderInvokeOperationInput,
  AgentProviderOperationResult,
  AgentProviderStartTurnInput,
  AgentProviderTurnInterruptionResult,
  AgentProviderSession,
  AgentProviderSpawnCollaborationInput,
  AgentGeneratedResourceInspection,
  AgentSessionBindingCreatedObserver,
  AgentProviderTurnExecution,
  AgentTurnSteeringResult,
} from "./sessions.js";
import { validateAgentTurnSteeringResult } from "./steeringValidation.js";
import { createValidatedAgentTurnExecution, adoptValidatedAgentTurnExecution, type ValidatedAgentTurnExecution, type AdoptedAgentTurnExecution } from "./turnExecution/execution.js";
import { validateAgentProviderTurnInterruptionResult } from "./turnExecution/receipts.js";
import { createAgentTurnRequestAdmission, type AgentTurnRequestAdmission, type PendingAgentRequest } from "./turnExecution/requests.js";
import { createAgentSessionAdmission } from "./sessionAdmission.js";
import type { SessionInteractionOwner } from "./sessionInteractions/lifetime.js";
import type { AgentExecutionInputSupport } from "./executionInput/types.js";
import { createExecutionInputCensus } from "./executionInput/lifetime.js";
import { createSessionTokenUsageAccounting, type SessionTokenUsageAccounting } from "./usage/session.js";
import { SESSION_STOPPED, untilStopped } from "./internal/untilStopped.js";
import { enterCleanupAttempt, type AgentCleanupAttemptSlot } from "./cleanupAttempts.js";
import { observeAgentAcknowledgement, observeAgentReportedExecutionStart, publishAgentApplicationCallbackDiagnostic,
  reportAgentApplicationCallbackFailure, type ApplicationCallbackReporter } from "./internal/acknowledgementObserver.js";
import { AgentCleanupOwedError, agentCleanupOwed, parseAgentCleanupOutcome, requireAgentCleanupComplete, type AgentCleanupOutcome } from "./cleanupOutcome.js";
import { admitAgentDelivery, refuseAgentDelivery } from "./deliveryRefusals.js";
import { callerSignalBeside, createAgentRuntimeSessionCloseReason } from "./sessionCloseReason.js";
import { createAgentEventOutput } from "./outputs.js";
import {
  admitAgentStructuredOutputTurn,
  type AgentStructuredOutputBinding,
} from "./structuredOutput/admission.js";

//                Session Validation
// ------------------------------------------------------------------------------------------------

function validateCloseReason(reason: AgentProviderCloseSessionInput["reason"]): void {
  if (reason !== undefined && !["idle", "shutdown", "replaced", "contract_rejected", "error", "other"].includes(reason)) {
    throw new TypeError("Provider session close reason is unsupported.");
  }
}

function validateSessionPorts(
  capabilities: AgentCapabilities,
  session: AgentProviderSession,
): void {
  if (
    !hasExactOwnKeys(session, [
      "binding",
      ...(Object.hasOwn(session, "approvalPolicy") ? ["approvalPolicy"] : []),
      "startTurn",
      "interruption",
      "steering",
      "configuration",
      "operations",
      "managedContent",
      "environment",
      "collaboration",
      "generatedResources",
      "close",
    ]) ||
    typeof session.startTurn !== "function" ||
    typeof session.close !== "function" ||
    session.interruption === null ||
    typeof session.interruption !== "object" ||
    !["supported", "unsupported"].includes(session.interruption.kind) ||
    session.steering === null ||
    typeof session.steering !== "object" ||
    !["supported", "unsupported"].includes(session.steering.kind) ||
    session.configuration === null ||
    typeof session.configuration !== "object" ||
    !["managed", "selectable"].includes(session.configuration.kind) ||
    session.operations === null ||
    typeof session.operations !== "object" ||
    !["supported", "unsupported"].includes(session.operations.kind) ||
    session.managedContent === null ||
    typeof session.managedContent !== "object" ||
    !["supported", "unsupported"].includes(session.managedContent.kind) ||
    session.environment === null ||
    typeof session.environment !== "object" ||
    !["read", "read_and_watch", "unsupported"].includes(session.environment.kind) ||
    session.collaboration === null ||
    typeof session.collaboration !== "object" ||
    !["supported", "unsupported"].includes(session.collaboration.kind) ||
    session.generatedResources === null ||
    typeof session.generatedResources !== "object" ||
    !["supported", "unsupported"].includes(session.generatedResources.kind)
  ) {
    throwAgentProviderContractError(
      capabilities.providerKey,
      "invalid_session",
      `Provider ${capabilities.providerKey} returned an incomplete session.`,
    );
  }
  if (
    !hasExactOwnKeys(
      session.interruption,
      session.interruption.kind === "supported"
        ? ["kind", "interruptTurn"]
        : ["kind"],
    ) ||
    !hasExactOwnKeys(
      session.steering,
      session.steering.kind === "supported"
        ? ["kind", "steerTurn"]
        : ["kind"],
    ) ||
    !hasExactOwnKeys(
      session.configuration,
      session.configuration.kind === "selectable"
        ? ["kind", "listConfiguration", "applyConfigurationSelection"]
        : ["kind"],
    ) ||
    !hasExactOwnKeys(
      session.operations,
      session.operations.kind === "supported"
        ? ["kind", "listOperations", "invokeOperation"]
        : ["kind"],
    ) ||
    !hasExactOwnKeys(
      session.managedContent,
      session.managedContent.kind === "supported"
        ? ["kind", "listManagedContent"]
        : ["kind"],
    ) ||
    !hasExactOwnKeys(
      session.environment,
      session.environment.kind === "unsupported"
        ? ["kind"]
        : session.environment.kind === "read"
          ? ["kind", "domains", "readEnvironment"]
          : ["kind", "domains", "readEnvironment", "watchEnvironment"],
    ) ||
    !hasExactOwnKeys(
      session.collaboration,
      session.collaboration.kind === "supported"
        ? ["kind", "spawnCollaboration", "controlCollaboration"]
        : ["kind"],
    ) ||
    !hasExactOwnKeys(
      session.generatedResources,
      session.generatedResources.kind === "supported"
        ? ["kind", "getGeneratedResource"]
        : ["kind"],
    ) ||
    (session.interruption.kind === "supported") !==
      capabilities.turns.interrupt ||
    (session.steering.kind === "supported") !==
      (capabilities.turns.steer.kind === "supported") ||
    session.configuration.kind !== capabilities.configuration.kind ||
    (session.interruption.kind === "supported" &&
      typeof session.interruption.interruptTurn !== "function") ||
    (session.steering.kind === "supported" &&
      typeof session.steering.steerTurn !== "function") ||
    (session.configuration.kind === "selectable" &&
      (typeof session.configuration.listConfiguration !== "function" ||
        typeof session.configuration.applyConfigurationSelection !== "function")) ||
    (session.operations.kind === "supported") !==
      (capabilities.operations.kind === "supported") ||
    (session.operations.kind === "supported" &&
      (typeof session.operations.listOperations !== "function" ||
        typeof session.operations.invokeOperation !== "function")) ||
    (session.managedContent.kind === "supported") !==
      (capabilities.managedContent.kind === "supported") ||
    (session.managedContent.kind === "supported" &&
      typeof session.managedContent.listManagedContent !== "function") ||
    session.environment.kind !== capabilities.environment.session.kind ||
    (session.environment.kind !== "unsupported" &&
      (typeof session.environment.readEnvironment !== "function" ||
        (session.environment.kind === "read_and_watch" &&
          typeof session.environment.watchEnvironment !== "function"))) ||
    (session.collaboration.kind === "supported") !==
      (capabilities.collaboration.kind === "supported") ||
    (session.collaboration.kind === "supported" &&
      (typeof session.collaboration.spawnCollaboration !== "function" ||
        typeof session.collaboration.controlCollaboration !== "function")) ||
    (session.generatedResources.kind === "supported") !==
      (capabilities.generatedResources.kind === "supported") ||
    (session.generatedResources.kind === "supported" &&
      typeof session.generatedResources.getGeneratedResource !== "function")
  ) {
    throwAgentProviderContractError(
      capabilities.providerKey,
      "capability_port_mismatch",
      `Provider ${capabilities.providerKey} session ports do not match its capabilities.`,
    );
  }
}

interface ObservedAgentItem {
  readonly itemKind: AgentItemKind;
  readonly status: AgentItemStatus;
  readonly inProgressObserved: boolean;
  readonly terminal: boolean;
}

interface AgentTurnSequenceState {
  readonly fileChangeMode: AgentCapabilities["output"]["fileChanges"];
  readonly observedItems: Map<string, ObservedAgentItem>;
  readonly proposedPlans: Map<string, string>;
  readonly generatedResourceIds: Set<string>;
  started: boolean;
  terminal: boolean;
  finalDiffObserved: boolean;
}

interface AgentContextUsageSequenceState {
  readonly latestByScope: Map<AgentContextMeasurementScope, AgentContextUsage>;
  readonly compactionReadyScopes: Set<AgentContextMeasurementScope>;
}

interface TrackedAgentOperationInvocation {
  readonly invocation: AgentOperationInvocation;
  result?: AgentOperationResult;
}

interface AgentInteractionSequenceState {
  readonly operationResults: Map<string, AgentOperationResult>;
  readonly operationInvocations: Map<string, TrackedAgentOperationInvocation>;
  readonly collaborationNodes: Map<string, AgentCollaborationNode>;
  readonly streamedCollaborationIds: Set<string>;
  readonly collaborationControlNodes: Map<string, AgentCollaborationNode>;
  readonly collaborationSpawnReservations: Map<
    string,
    AgentCollaborationSpawnReservation
  >;
  readonly generatedResources: Map<string, AgentGeneratedResourceDescriptor>;
  readonly tokenUsage: SessionTokenUsageAccounting;
}

const TERMINAL_COLLABORATION_STATUSES = new Set([
  "completed",
  "failed",
  "canceled",
]);

interface AgentCollaborationSpawnReservation {
  readonly parentCollaborationId?: string;
  readonly createdAt: number;
}

interface AgentCollaborationGraphCandidate {
  readonly collaborationId: string;
  readonly rootCollaborationId: string;
  readonly parentCollaborationId?: string;
  readonly active: boolean;
}

type AgentCollaborationGraphAdmission =
  | Readonly<{
      kind: "admitted";
      parent?: AgentCollaborationNode;
    }>
  | Readonly<{ kind: "conflict" }>
  | Readonly<{ kind: "capacity_exceeded" }>;

function matchesCollaborationSpawnIdentity(
  node: AgentCollaborationNode,
  identity: Pick<AgentCollaborationNode,
    "collaborationId" | "parentCollaborationId" | "rootCollaborationId" | "role" | "title" | "objective" | "createdAt">,
): boolean {
  return node.collaborationId === identity.collaborationId
    && node.parentCollaborationId === identity.parentCollaborationId
    && node.rootCollaborationId === identity.rootCollaborationId
    && node.role === identity.role
    && node.title === identity.title
    && node.objective === identity.objective
    && node.createdAt === identity.createdAt;
}

function evaluateCollaborationGraphAdmission(input: {
  readonly capability: Extract<
    AgentCapabilities["collaboration"],
    Readonly<{ kind: "supported" }>
  >;
  readonly candidate: AgentCollaborationGraphCandidate;
  readonly nodes: ReadonlyMap<string, AgentCollaborationNode>;
  readonly reservations: ReadonlyMap<
    string,
    AgentCollaborationSpawnReservation
  >;
  readonly stream?: {
    readonly occurredAt: number;
    readonly observedIds: ReadonlySet<string>;
    readonly controlNodes: ReadonlyMap<string, AgentCollaborationNode>;
  };
}): AgentCollaborationGraphAdmission {
  const existing = input.nodes.get(input.candidate.collaborationId);
  if (existing !== undefined) {
    const parent = existing.parentCollaborationId === undefined
      ? undefined
      : input.nodes.get(existing.parentCollaborationId);
    return parent === undefined
      ? Object.freeze({ kind: "admitted" })
      : Object.freeze({ kind: "admitted", parent });
  }

  const reservation = input.reservations.get(input.candidate.collaborationId);
  if (
    reservation !== undefined
    && reservation.parentCollaborationId
      !== input.candidate.parentCollaborationId
  ) {
    return Object.freeze({ kind: "conflict" });
  }

  const parent = input.candidate.parentCollaborationId === undefined
    ? undefined
    : input.nodes.get(input.candidate.parentCollaborationId);
  if (
    (input.candidate.parentCollaborationId === undefined
      && input.candidate.rootCollaborationId
        !== input.candidate.collaborationId)
    || (input.candidate.parentCollaborationId !== undefined
      && (
        parent === undefined
        || input.candidate.rootCollaborationId !== parent.rootCollaborationId
        || TERMINAL_COLLABORATION_STATUSES.has(parent.status)
        || parent.closedAt !== undefined
      ))
  ) {
    return Object.freeze({ kind: "conflict" });
  }

  let depth = 1;
  const visitedIds = new Set([input.candidate.collaborationId]);
  for (let ancestor = parent; ancestor !== undefined;) {
    if (visitedIds.has(ancestor.collaborationId)) {
      return Object.freeze({ kind: "conflict" });
    }
    visitedIds.add(ancestor.collaborationId);
    depth += 1;
    if (ancestor.parentCollaborationId === undefined) break;
    ancestor = input.nodes.get(ancestor.parentCollaborationId);
    if (ancestor === undefined) {
      return Object.freeze({ kind: "conflict" });
    }
  }

  if (reservation !== undefined) {
    return parent === undefined
      ? Object.freeze({ kind: "admitted" })
      : Object.freeze({ kind: "admitted", parent });
  }

  const unmaterializedReservations = [...input.reservations].filter(
    ([collaborationId]) => !input.nodes.has(collaborationId),
  );
  const childCount = parent === undefined
    ? 0
    : [...input.nodes.values()].filter(
        (node) => node.parentCollaborationId === parent.collaborationId,
      ).length
      + unmaterializedReservations.filter(
        ([, retainedReservation]) =>
          retainedReservation.parentCollaborationId === parent.collaborationId,
      ).length;
  const stream = input.stream;
  const activeCount = [...input.nodes.values()].filter((node) => {
    const active = !TERMINAL_COLLABORATION_STATUSES.has(node.status);
    if (stream === undefined) return active;
    // A control may see past the queued event. Use its capacity evidence
    // only strictly after the terminal timestamp. Within that clock tick,
    // only an earlier stream event establishes that the node ended first.
    if (stream.observedIds.has(node.collaborationId)) {
      if (!active) return false;
    } else if (Date.parse(node.createdAt) > stream.occurredAt) return false;
    const terminalAt = stream.controlNodes.get(node.collaborationId)?.terminalAt ?? node.terminalAt;
    return terminalAt === undefined || Date.parse(terminalAt) >= stream.occurredAt;
  }).length + unmaterializedReservations.filter(([, pending]) =>
    stream === undefined || pending.createdAt <= stream.occurredAt).length;
  if (
    input.nodes.size + unmaterializedReservations.length
      >= AGENT_COLLABORATION_GRAPH_LIMITS.maxNodes
    || childCount >= input.capability.maxChildrenPerNode
    || depth > input.capability.maxDepth
    || (
      input.candidate.active
      && activeCount >= input.capability.maxActiveNodes
    )
  ) {
    return Object.freeze({ kind: "capacity_exceeded" });
  }

  return parent === undefined
    ? Object.freeze({ kind: "admitted" })
    : Object.freeze({ kind: "admitted", parent });
}

interface ActiveAgentTurn {
  readonly turnId: AgentTurnId;
  readonly pendingRequests: Map<string, PendingAgentRequest>;
  readonly state: AgentTurnSequenceState;
  readonly inFlightOperations: Set<Promise<void>>;
  readonly owner: ValidatedAgentTurnExecution;
}

function invalidTurnSequence(
  providerKey: AgentProviderKey,
  message: string,
): never {
  return throwAgentProviderContractError(
    providerKey,
    "invalid_turn_sequence",
    message,
  );
}

function completeTurnSequence(input: {
  readonly providerKey: AgentProviderKey;
  readonly state: AgentTurnSequenceState;
  readonly requests: AgentTurnRequestAdmission;
}): void {
  if (input.requests.hasUnclaimedRequest()) {
    invalidTurnSequence(
      input.providerKey,
      "Provider completed a turn while an interaction request remained pending.",
    );
  }
  input.state.terminal = true;
}

const FINAL_DIFF_TRAILING_EVENT_TYPES: readonly AgentEvent["type"][] = [
  "artifact.referenced",
  "collaboration.updated",
  "operation.updated",
  "provider.diagnostic",
  "request.unavailable",
  "resource.updated",
  "runtime.error",
  "runtime.warning",
  "turn.completed",
  "usage.observed",
];

const TERMINAL_ITEM_STATUSES = new Set<AgentItemStatus>([
  "completed",
  "failed",
  "canceled",
]);

function observeItemLifecycle(input: {
  readonly providerKey: AgentProviderKey;
  readonly event: Extract<
    AgentEvent,
    {
      readonly type: "item.started" | "item.updated" | "item.completed";
    }
  >;
  readonly state: AgentTurnSequenceState;
}): void {
  const { event, providerKey, state } = input;
  const previous = state.observedItems.get(event.payload.itemId);
  if (
    event.type === "item.completed"
    && !TERMINAL_ITEM_STATUSES.has(event.payload.status)
  ) {
    invalidTurnSequence(
      providerKey,
      "Provider completed an item without a terminal item status.",
    );
  }
  if (previous?.terminal) {
    invalidTurnSequence(
      providerKey,
      "Provider emitted an item lifecycle event after the item became terminal.",
    );
  }
  if (
    previous?.itemKind !== undefined
    // A provider may learn an initially unknown item's classification on a later observation.
    && previous.itemKind !== "unknown"
    && previous.itemKind !== event.payload.itemKind
  ) {
    invalidTurnSequence(
      providerKey,
      "Provider changed the kind of an existing item identity.",
    );
  }
  if (previous !== undefined && event.type === "item.started") {
    invalidTurnSequence(
      providerKey,
      "Provider started an item identity more than once.",
    );
  }
  if (previous?.inProgressObserved && event.payload.status === "pending") {
    invalidTurnSequence(
      providerKey,
      "Provider regressed an in-progress item to pending.",
    );
  }

  state.observedItems.set(event.payload.itemId, {
    itemKind: event.payload.itemKind,
    status: event.payload.status,
    inProgressObserved:
      previous?.inProgressObserved === true
      || event.payload.status === "in_progress",
    terminal:
      event.type === "item.completed"
      || TERMINAL_ITEM_STATUSES.has(event.payload.status),
  });
}

function hasLiveApprovalSubject(request: AgentRequest, state: AgentTurnSequenceState): boolean {
  if (request.requestKind !== "approval") return true;
  if (request.subject.kind === "plan") return state.proposedPlans.get(request.subject.artifactId) === request.requestId;
  const item = state.observedItems.get(request.subject.itemId);
  return item !== undefined && !item.terminal && (
    item.status === "pending" || item.status === "in_progress" || (item.status === "unknown" && item.inProgressObserved)
  );
}

function assertApprovalSubjectCorrelation(input: {
  readonly providerKey: AgentProviderKey;
  readonly request: AgentRequest;
  readonly state: AgentTurnSequenceState;
}): void {
  if (!hasLiveApprovalSubject(input.request, input.state)) {
    invalidTurnSequence(input.providerKey, input.request.requestKind === "approval" && input.request.subject.kind === "plan"
      ? "Provider approval request does not identify a proposed plan from this turn."
      : "Provider approval request does not identify a live item from this turn.");
  }
}

function assertPendingApprovalSubjectCorrelations(input: {
  readonly providerKey: AgentProviderKey;
  readonly requests: AgentTurnRequestAdmission;
  readonly state: AgentTurnSequenceState;
}): void {
  for (const pending of input.requests.unclaimedRequests()) {
    assertApprovalSubjectCorrelation({
      providerKey: input.providerKey,
      request: pending.request,
      state: input.state,
    });
  }
}

function observeContextUsage(input: {
  readonly providerKey: AgentProviderKey;
  readonly usage: AgentContextUsage;
  readonly state: AgentContextUsageSequenceState;
}): void {
  const previous = input.state.latestByScope.get(input.usage.measurementScope);
  if (previous !== undefined) {
    if (JSON.stringify(previous) === JSON.stringify(input.usage)) {
      invalidTurnSequence(
        input.providerKey,
        "Provider emitted a duplicate context usage sample.",
      );
    }
    if (
      input.usage.usedTokens < previous.usedTokens
      && !input.state.compactionReadyScopes.has(input.usage.measurementScope)
    ) {
      invalidTurnSequence(
        input.providerKey,
        "Provider context occupancy cannot decrease without completed compaction.",
      );
    }
  }
  input.state.latestByScope.set(input.usage.measurementScope, input.usage);
  input.state.compactionReadyScopes.delete(input.usage.measurementScope);
}

function observeContextMaterializationBoundary(
  state: AgentContextUsageSequenceState,
): void {
  state.latestByScope.delete("materialization");
  state.compactionReadyScopes.delete("materialization");
}

function observeTurnEvent(input: {
  readonly providerKey: AgentProviderKey;
  readonly event: AgentEvent;
  readonly state: AgentTurnSequenceState;
  readonly pendingRequests: Map<string, PendingAgentRequest>;
  readonly requests: AgentTurnRequestAdmission;
  readonly contextUsageState: AgentContextUsageSequenceState;
}): void {
  const {
    contextUsageState,
    event,
    requests,
    providerKey,
    state,
  } = input;
  if (state.terminal) {
    invalidTurnSequence(
      providerKey,
      "Provider emitted an event after turn completion.",
    );
  }
  if (event.type === "turn.started") {
    if (state.started) {
      invalidTurnSequence(
        providerKey,
        "Provider emitted turn.started more than once.",
      );
    }
    state.started = true;
  } else if (!state.started) {
    invalidTurnSequence(
      providerKey,
      "Provider emitted turn data before turn.started.",
    );
  }
  if (state.fileChangeMode === "final_diff") {
    if (event.type === "turn.diff.updated") {
      if (requests.hasUnclaimedRequest()) {
        invalidTurnSequence(
          providerKey,
          "Provider emitted a terminal diff while an interaction request remained pending.",
        );
      }
      if (state.finalDiffObserved) {
        invalidTurnSequence(
          providerKey,
          "Provider emitted more than one terminal diff for a turn.",
        );
      }
      state.finalDiffObserved = true;
    } else if (
      state.finalDiffObserved &&
      !FINAL_DIFF_TRAILING_EVENT_TYPES.includes(event.type)
    ) {
      invalidTurnSequence(
        providerKey,
        "Provider emitted turn materialization after its terminal diff.",
      );
    }
  }
  if (
    event.type === "item.started"
    || event.type === "item.updated"
    || event.type === "item.completed"
  ) {
    observeItemLifecycle({ providerKey, event, state });
    assertPendingApprovalSubjectCorrelations({
      providerKey,
      requests,
      state,
    });
    if (
      event.payload.itemKind === "context_compaction"
      && event.type === "item.completed"
      && event.payload.status === "completed"
    ) {
      for (const scope of ["session", "materialization"] as const) {
        contextUsageState.compactionReadyScopes.add(scope);
      }
    }
  }
  if (event.type === "turn.plan.proposed") {
    state.proposedPlans.set(event.payload.artifactId, event.payload.requestId);
    assertPendingApprovalSubjectCorrelations({
      providerKey,
      requests,
      state,
    });
  }
  if (event.type === "context.usage.updated") {
    observeContextUsage({
      providerKey,
      usage: event.payload,
      state: contextUsageState,
    });
  }
  if (event.type === "request.opened") {
    assertApprovalSubjectCorrelation({
      providerKey,
      request: event.payload.request,
      state,
    });
    requests.open({
      request: event.payload.request,
      turnId: event.turnId,
    });
  }
  if (event.type === "request.unavailable") requests.unavailable(event.payload.requestId);
  if (event.type === "turn.state_changed") {
    const waiting = event.payload.state === "waiting_for_request";
    if (
      waiting &&
      !requests.hasOpened(event.payload.requestId as string)
    ) {
      invalidTurnSequence(
        providerKey,
        "Provider entered a waiting state for a request it did not open.",
      );
    }
  }
  if (event.type === "turn.completed") {
    if (event.payload.outcome !== "completed") requests.withdraw();
    completeTurnSequence({ providerKey, state, requests });
  }
}

function observeTurnOutput(input: {
  readonly capabilities: AgentCapabilities;
  readonly providerKey: AgentProviderKey;
  readonly output: AgentProviderOutput;
  readonly state: AgentTurnSequenceState;
  readonly pendingRequests: Map<string, PendingAgentRequest>;
  readonly requests: AgentTurnRequestAdmission;
  readonly contextUsageState: AgentContextUsageSequenceState;
  readonly interactionState: AgentInteractionSequenceState;
}): void {
  if (
    input.output.kind === "lifecycle"
    && input.output.lifecycle.type === "process.started"
  ) {
    observeContextMaterializationBoundary(input.contextUsageState);
  }
  if (input.output.kind !== "event") return;
  if (input.output.event.type === "operation.updated") {
    const result = validateAgentOperationResultTransition({
      providerKey: input.providerKey,
      candidate: input.output.event.payload.result,
      previous: input.interactionState.operationResults.get(
        input.output.event.payload.result.invocationId,
      ),
    });
    input.interactionState.operationResults.set(result.invocationId, result);
    const invocation = input.interactionState.operationInvocations.get(
      result.invocationId,
    );
    if (invocation !== undefined) invocation.result = result;
  }
  if (input.output.event.type === "collaboration.updated") {
    const collaborationId = input.output.event.payload.node.collaborationId;
    const admittedNode = input.interactionState.collaborationNodes.get(collaborationId);
    const previous = input.interactionState.streamedCollaborationIds.has(collaborationId) ? admittedNode : undefined;
    const node = validateAgentCollaborationNodeForCapabilities({
      capabilities: input.capabilities,
      isUsageScopeAdmitted: input.interactionState.tokenUsage.hasScope,
      candidate: input.output.event.payload.node,
      previous,
    });
    if (previous === undefined && admittedNode !== undefined && !matchesCollaborationSpawnIdentity(node, admittedNode)) {
      throwAgentProviderContractError(
        input.providerKey,
        "output_collaboration_mismatch",
        "Provider changed immutable collaboration identity.",
      );
    }
    const capability = input.capabilities.collaboration;
    if (capability.kind !== "supported") {
      throwAgentProviderContractError(
        input.providerKey,
        "output_capability_mismatch",
        "Provider emitted collaboration state without declaring support.",
      );
    }
    const admission = evaluateCollaborationGraphAdmission({
      capability,
      candidate: {
        collaborationId: node.collaborationId,
        rootCollaborationId: node.rootCollaborationId,
        ...(node.parentCollaborationId === undefined
          ? {}
          : { parentCollaborationId: node.parentCollaborationId }),
        active: !TERMINAL_COLLABORATION_STATUSES.has(node.status),
      },
      nodes: input.interactionState.collaborationNodes,
      reservations: input.interactionState.collaborationSpawnReservations,
      stream: {
        occurredAt: Date.parse(input.output.event.occurredAt),
        observedIds: input.interactionState.streamedCollaborationIds,
        controlNodes: input.interactionState.collaborationControlNodes,
      },
    });
    if (admission.kind === "conflict") {
      throwAgentProviderContractError(
        input.providerKey,
        "output_collaboration_mismatch",
        "Provider emitted a collaboration node outside the canonical graph.",
      );
    }
    if (admission.kind === "capacity_exceeded") {
      throwAgentProviderContractError(
        input.providerKey,
        "output_capability_mismatch",
        "Provider emitted a collaboration graph outside its declared limits.",
      );
    }
    input.interactionState.collaborationNodes.set(node.collaborationId, node);
    input.interactionState.streamedCollaborationIds.add(node.collaborationId);
  }
  if (input.output.event.type === "resource.updated") {
    const capability = input.capabilities.generatedResources;
    const resourceId = input.output.event.payload.resource.resourceId;
    if (
      capability.kind !== "supported"
      || (
        !input.state.generatedResourceIds.has(resourceId)
        && input.state.generatedResourceIds.size >= capability.maxResourcesPerTurn
      )
    ) {
      throwAgentProviderContractError(
        input.providerKey,
        "output_capability_mismatch",
        "Provider exceeded its declared generated-resource count for the turn.",
      );
    }
    const resource = validateAgentGeneratedResourceForCapabilities({
      capabilities: input.capabilities,
      candidate: input.output.event.payload.resource,
      expectedResourceId: input.output.event.payload.resource.resourceId,
      previous: input.interactionState.generatedResources.get(
        input.output.event.payload.resource.resourceId,
      ),
    });
    input.state.generatedResourceIds.add(resource.resourceId);
    input.interactionState.generatedResources.set(resource.resourceId, resource);
  }
  observeTurnEvent({
    providerKey: input.providerKey,
    event: input.output.event,
    state: input.state,
    pendingRequests: input.pendingRequests,
    requests: input.requests,
    contextUsageState: input.contextUsageState,
  });
  if (input.output.event.type === "usage.observed") {
    input.interactionState.tokenUsage.admit(input.output.event);
  }
}

const SESSION_OPERATION_OBSERVATION_EVENT_TYPES = new Set<AgentEvent["type"]>([
  "item.started",
  "item.updated",
  "item.completed",
  "progress.updated",
  "context.usage.updated",
  "operation.updated",
  "resource.updated",
  "runtime.warning",
  "runtime.error",
  "runtime.retrying",
  "provider.diagnostic",
  "usage.observed",
]);

function observeSessionOperationOutput(input: {
  readonly capabilities: AgentCapabilities;
  readonly providerKey: AgentProviderKey;
  readonly output: AgentProviderOutput;
  readonly state: AgentTurnSequenceState;
  readonly contextUsageState: AgentContextUsageSequenceState;
  readonly interactionState: AgentInteractionSequenceState;
}): void {
  if (input.output.kind === "event") {
    const event = input.output.event;
    if (!SESSION_OPERATION_OBSERVATION_EVENT_TYPES.has(event.type)) {
      invalidTurnSequence(
        input.providerKey,
        "Provider emitted turn-owned output from a session operation.",
      );
    }
    if (
      (
        event.type === "item.started"
        || event.type === "item.updated"
        || event.type === "item.completed"
      )
      && event.payload.itemKind !== "context_compaction"
    ) {
      invalidTurnSequence(
        input.providerKey,
        "Provider emitted a non-compaction item from a session operation.",
      );
    }
  }
  const pendingRequests = new Map<string, PendingAgentRequest>();
  observeTurnOutput({
    capabilities: input.capabilities,
    providerKey: input.providerKey,
    output: input.output,
    state: input.state,
    pendingRequests,
    requests: createAgentTurnRequestAdmission({ providerKey: input.providerKey,
      sessionAdmission: createAgentSessionAdmission(input.providerKey), pendingRequests, canRestore: () => false, canRestoreRequest: () => false }),
    contextUsageState: input.contextUsageState,
    interactionState: input.interactionState,
  });
}

type OpenAgentItemEvent = Extract<AgentEvent, { readonly type: "item.started" | "item.updated" }>;

/**
 * Records each output an operation's application is about to receive, keeping the last snapshot of every item it saw
 * start and not end. While one is open, the session's stop holds `complete`, which it runs once no provider output can
 * reach the application any more, with each item still open.
 */
function trackOpenOperationItems(input: {
  readonly hold: (complete: () => void) => () => void;
  readonly complete: (item: OpenAgentItemEvent) => void;
}): (output: AgentProviderOutput) => void {
  const open = new Map<string, OpenAgentItemEvent>();
  let release: (() => void) | undefined;
  const completeOpen = (): void => {
    release?.();
    release = undefined;
    const items = [...open.values()];
    open.clear();
    for (const item of items) input.complete(item);
  };
  return (output) => {
    if (output.kind !== "event") return;
    const { event } = output;
    if (event.type !== "item.started" && event.type !== "item.updated" && event.type !== "item.completed") return;
    if (event.type === "item.completed" || TERMINAL_ITEM_STATUSES.has(event.payload.status)) open.delete(event.payload.itemId);
    else open.set(event.payload.itemId, event);
    if (open.size > 0) release ??= input.hold(completeOpen);
    else {
      release?.();
      release = undefined;
    }
  };
}

function trackActiveTurnOperation(
  turn: ActiveAgentTurn | null,
): (() => void) | null {
  if (!turn) return null;
  let settle!: () => void;
  const settlement = new Promise<void>((resolve) => {
    settle = resolve;
  });
  turn.inFlightOperations.add(settlement);
  return () => {
    turn.inFlightOperations.delete(settlement);
    settle();
  };
}

export function assertAgentTurnInputCapability(input: {
  readonly capability: AgentOperationInputCapability;
  readonly parts: AgentProviderStartTurnInput["parts"];
  readonly providerKey: AgentProviderKey;
}): void {
  const imageParts = input.parts.filter((part) => part.type === "image");
  if (imageParts.length > 0) {
    const imageCapability = input.capability.images;
    if (imageCapability.kind === "unsupported") {
      throwAgentProviderContractError(
        input.providerKey,
        "input_capability_mismatch",
        `Provider ${input.providerKey} does not accept image input.`,
      );
    }

    const reject = (reason: string): never =>
      throwAgentProviderContractError(
        input.providerKey,
        "input_capability_mismatch",
        `Provider ${input.providerKey} cannot accept this image input: ${reason}.`,
      );

    if (imageParts.length > imageCapability.maxImages) {
      reject("image count exceeds the declared limit");
    }
    if (
      !imageCapability.supportsImageOnly &&
      !input.parts.some((part) => part.type === "text" && part.text.trim().length > 0)
    ) {
      reject("image-only input is unsupported");
    }

    let totalBytes = 0;
    for (const part of imageParts) {
      const { source } = part;
      if (!imageCapability.sourceKinds.includes(source.type)) {
        reject(`source kind ${source.type} is unsupported`);
      }
      if (!imageCapability.mediaTypes.includes(source.mediaType)) {
        reject(`media type ${source.mediaType} is unsupported`);
      }
      if (source.byteSize > imageCapability.maxBytesPerImage) {
        reject("an image exceeds the declared byte limit");
      }
      if (
        source.widthPixels > imageCapability.maxWidthPixels ||
        source.heightPixels > imageCapability.maxHeightPixels ||
        source.widthPixels * source.heightPixels
          > imageCapability.maxPixelsPerImage
      ) {
        reject("an image exceeds the declared dimension or pixel limit");
      }
      totalBytes += source.byteSize;
    }
    if (totalBytes > imageCapability.maxTotalBytes) {
      reject("aggregate image bytes exceed the declared limit");
    }
  }

  const contentReferenceParts = input.parts.filter(
    (part) => part.type === "content_reference",
  );
  if (contentReferenceParts.length === 0) return;
  const contentReferenceCapability = input.capability.contentReferences;
  const rejectReference = (reason: string): never =>
    throwAgentProviderContractError(
      input.providerKey,
      "input_capability_mismatch",
      `Provider ${input.providerKey} cannot accept this content reference input: ${reason}.`,
    );
  if (contentReferenceParts.length > AGENT_CONTENT_REFERENCES_MAX_LENGTH) {
    rejectReference("content reference count exceeds the protocol limit");
  }
  if (contentReferenceCapability.kind === "unsupported") {
    return rejectReference("content references are unsupported");
  }
  if (contentReferenceParts.length > contentReferenceCapability.maxReferences) {
    rejectReference("content reference count exceeds the declared limit");
  }
  if (
    !contentReferenceCapability.arguments
    && contentReferenceParts.some((part) => part.arguments !== undefined)
  ) {
    rejectReference("reference arguments are unsupported");
  }
  const textIssue = findAgentContentReferenceTextIssue({
    prompt: input.parts.filter((part) => part.type === 'text').map((part) => part.text).join('\n'),
    arguments: contentReferenceParts.map((part) => part.arguments ?? ''),
    textFormats: contentReferenceCapability.textFormats,
  });
  if (textIssue) rejectReference(`${textIssue.target} must use ${textIssue.format} text`);
}

export function createAgentSessionValidationOwner(
  capabilities: AgentCapabilities,
  sessionId: AgentSessionId,
  structuredOutputBinding?: AgentStructuredOutputBinding,
  executionInputSupport?: AgentExecutionInputSupport,
  reportApplicationCallbackFailure?: ApplicationCallbackReporter,
) {
  const providerKey = capabilities.providerKey;
  const sessionLifetime = new AbortController();

  const sessionAdmission = createAgentSessionAdmission<ActiveAgentTurn>(providerKey);
  const contextUsageState: AgentContextUsageSequenceState = {
    latestByScope: new Map<AgentContextMeasurementScope, AgentContextUsage>(),
    compactionReadyScopes: new Set<AgentContextMeasurementScope>(),
  };
  const interactionState: AgentInteractionSequenceState = {
    operationResults: new Map<string, AgentOperationResult>(),
    operationInvocations: new Map(),
    collaborationNodes: new Map<string, AgentCollaborationNode>(),
    streamedCollaborationIds: new Set(),
    collaborationControlNodes: new Map(),
    collaborationSpawnReservations: new Map(),
    generatedResources: new Map<string, AgentGeneratedResourceDescriptor>(),
    tokenUsage: createSessionTokenUsageAccounting(providerKey, sessionId),
  };
  let closed = false;
  let unusable = false;
  let closing: (() => Promise<void>) | undefined;
  let requireInputContext = () => {};
  /** Each operation's completion of the items its application saw start and has not seen end. */
  const openOperationItems = new Set<() => void>();
  const executionInputCensus = createExecutionInputCensus(providerKey, () => {
    unusable = true;
    queueMicrotask(() => { void closing?.().catch(() => {}); });
  });

  const requireOpen = (): void => {
    if (closed)
      throwAgentProviderContractError(
        providerKey,
        "session_closed",
        "Provider session is closed.",
      );
  };
  const requireUsable = (): void => {
    requireOpen();
    if (unusable) {
      throwAgentProviderContractError(
        providerKey,
        "session_unusable",
        "Provider session cannot be reused after an incomplete operation.",
      );
    }
  };
  const outputContext = (
    turnId?: AgentTurnId,
  ): AgentProviderOutputValidationContext => ({
    capabilities,
    providerKey,
    sessionId,
    ...(turnId === undefined ? {} : { turnId }),
  });

  type CallerExecution = { kind: "caller"; input: AgentProviderStartTurnInput; binding?: AgentStructuredOutputBinding; start: (input: AgentProviderStartTurnInput) => AgentProviderTurnExecution };
  type NativeExecution = { kind: "native"; createCandidate: (signal: AbortSignal) => AgentProviderTurnExecution };
  function installExecution(token: object, turnId: AgentTurnId, source: CallerExecution): ValidatedAgentTurnExecution;
  function installExecution(token: object, turnId: AgentTurnId, source: NativeExecution): AdoptedAgentTurnExecution;
  function installExecution(token: object, turnId: AgentTurnId, source: CallerExecution | NativeExecution): ValidatedAgentTurnExecution | AdoptedAgentTurnExecution {
    const pendingRequests = new Map<string, PendingAgentRequest>();
    const state: AgentTurnSequenceState = {
      fileChangeMode: capabilities.output.fileChanges,
      observedItems: new Map<string, ObservedAgentItem>(),
      proposedPlans: new Map<string, string>(),
      generatedResourceIds: new Set<string>(),
      started: false, terminal: false, finalDiffObserved: false,
    };
    const inFlightOperations = new Set<Promise<void>>();
    const common: Omit<Parameters<typeof createValidatedAgentTurnExecution>[0], "turnInput" | "start"> = {
      providerKey, reportApplicationCallbackFailure, closeIssuer: sessionLifetime.signal,
      ...(executionInputSupport === undefined ? {} : { executionInputSupport }),
      executionInputCensus,
      ownsExecution: () => sessionAdmission.ownsExecution(token),
      requireInputContext: () => requireInputContext(),
      structuredOutputBound: source.kind === "caller" && source.binding !== undefined,
      pendingRequests, sessionAdmission, inFlightOperations,
      requireUsable,
      requireEntry() {
        if (capabilities.tokenUsage.kind === "supported") interactionState.tokenUsage.requireTurnEntry(turnId);
      },
      onEntered() {
        if (capabilities.tokenUsage.kind === "supported") interactionState.tokenUsage.enterTurn(turnId);
      },
      isTerminal: () => state.terminal,
      canRestoreRequest: (pending) => hasLiveApprovalSubject(pending.request, state),
      observe(candidate, requests) {
        const output = validateAgentProviderOutputForContext(candidate, {
          ...outputContext(turnId),
          ...(source.kind !== "caller" || source.binding === undefined
            ? {}
            : { structuredOutputBinding: source.binding }),
        });
        observeTurnOutput({ capabilities, providerKey, output, state, pendingRequests, requests,
          contextUsageState, interactionState });
        return output;
      },
      assertCompleted() {
        if (!state.started || !state.terminal || pendingRequests.size > 0) {
          invalidTurnSequence(providerKey, "Provider turn output must remain open until actual terminal completion.");
        }
      },
      release() { if (source.kind === "caller") sessionAdmission.releaseExecution(token); },
      retire() { unusable = true; },
      abandon: () => closing ? closing() : Promise.reject(new Error("Session cleanup is waiting for its opening owner.")),
    };
    const owner = source.kind === "caller"
      ? createValidatedAgentTurnExecution({ ...common, turnInput: source.input, start: source.start })
      : adoptValidatedAgentTurnExecution({ ...common, turnId, createCandidate: source.createCandidate });
    try { sessionAdmission.installExecution(token, { turnId, pendingRequests, state, inFlightOperations, owner }); }
    catch (cause) {
      owner.stop(cause instanceof Error ? cause : new Error("Execution installation failed.", { cause }));
      throw cause;
    }
    return owner;
  }
  const requireNativeContinuationSupport = (): void => {
    if (structuredOutputBinding !== undefined) {
      throwAgentProviderContractError(providerKey, "structured_output_unsupported",
        "Schema-bound sessions cannot dispatch native continuations without structured-output admission.");
    }
  };
  return {
    sessionAdmission, sessionLifetime, contextUsageState, interactionState, outputContext, requireUsable, reportApplicationCallbackFailure,
    get activeTurn() { return sessionAdmission.execution; },
    get closed() { return closed; },
    get unusable() { return unusable; },
    fence() { unusable = true; },
    stop() {
      unusable = true;
      sessionAdmission.stop();
      if (!sessionLifetime.signal.aborted) sessionLifetime.abort(createAgentRuntimeSessionCloseReason("The provider session was closed.", sessionLifetime.signal));
    },
    /** Registers an operation's completion of its open items until it releases them or the session's stop runs it. */
    holdOpenOperationItems(complete: () => void): () => void {
      openOperationItems.add(complete);
      return () => { openOperationItems.delete(complete); };
    },
    /** Once the session stopped, no provider output reaches the application: each operation completes what it left open. */
    completeOpenOperationItems() {
      for (const complete of [...openOperationItems]) complete();
    },
    completeClose() { closed = true; },
    installClose(close: () => Promise<void>) { closing = close; },
    installInputContextGuard(guard: () => void) { requireInputContext = guard; },
    reserveExecution: sessionAdmission.reserveExecution,
    ownsExecution: sessionAdmission.ownsExecution,
    releaseExecution: sessionAdmission.releaseExecution,
    admitTurnOutput(output: unknown, hasOutput: boolean) {
      if (structuredOutputBinding !== undefined && hasOutput) {
        throwAgentProviderContractError(providerKey, "structured_output_scope_mismatch",
          "A schema-bound session cannot override or remove its opening structured-output request.");
      }
      return admitAgentStructuredOutputTurn({ capabilities,
        ...(structuredOutputBinding === undefined ? {} : { binding: structuredOutputBinding }), output });
    },
    requireNativeContinuationSupport,
    installNativeExecution(token: object, turnId: AgentTurnId, createCandidate: (signal: AbortSignal) => AgentProviderTurnExecution) {
      requireNativeContinuationSupport();
      return installExecution(token, turnId, { kind: "native", createCandidate });
    },
    installCallerExecution(token: object, turnInput: AgentProviderStartTurnInput, start: (input: AgentProviderStartTurnInput) => AgentProviderTurnExecution, binding?: AgentStructuredOutputBinding) {
      return installExecution(token, turnInput.turnId, { kind: "caller", input: turnInput, start,
        ...(binding === undefined ? {} : { binding }) });
    },
  };
}
export type AgentSessionValidationOwner = ReturnType<typeof createAgentSessionValidationOwner>;

/** The runtime's own fence on each session it validated: whether the session can still take new work. */
const sessionUsability = new WeakMap<object, () => boolean>();

/**
 * Whether a session this runtime validated can still take new work: false once an operation it could not settle (an
 * uncertain steering or request resolution, a failure after an interruption's dispatch, a stopped turn) or a close made
 * it unusable. A session the runtime did not validate reports true.
 */
export function isAgentProviderSessionUsable(session: AgentProviderSession): boolean {
  return sessionUsability.get(session)?.() ?? true;
}

export function validateAgentProviderSession(input: {
  readonly capabilities: AgentCapabilities;
  readonly sessionId: AgentSessionId;
  readonly candidate: AgentProviderSession;
  readonly requestedApprovalPolicy?: AgentApprovalPolicy;
  readonly expectedBinding?: AgentSessionBinding;
  readonly sourceBinding?: AgentSessionBinding;
  readonly hostBindingLease?: AgentHostBindingLease;
  readonly sessionInteractionOwner?: SessionInteractionOwner;
  readonly validationOwner?: AgentSessionValidationOwner;
}): AgentProviderSession {
  const { capabilities, sessionId } = input;
  const providerKey = capabilities.providerKey;
  if (input.candidate === null || typeof input.candidate !== "object") {
    throwAgentProviderContractError(
      providerKey,
      "invalid_session",
      "Provider returned an invalid session.",
    );
  }

  let binding: AgentSessionBinding;
  try {
    binding = parseAgentSessionBinding(input.candidate.binding);
  } catch {
    throwAgentProviderContractError(
      providerKey,
      "invalid_binding",
      "Provider returned an invalid binding.",
    );
  }
  if (
    input.expectedBinding &&
    !matchesAgentSessionBinding(binding, input.expectedBinding)
  ) {
    throwAgentProviderContractError(
      providerKey,
      "resume_binding_mismatch",
      "Provider resumed another binding.",
    );
  }
  if (
    input.sourceBinding &&
    matchesAgentSessionBinding(binding, input.sourceBinding)
  ) {
    throwAgentProviderContractError(
      providerKey,
      "branch_binding_reused",
      "Provider branch reused its source binding.",
    );
  }
  validateSessionPorts(capabilities, input.candidate);
  const approvalPolicy = validateAgentSessionApprovalPolicy({
    providerKey,
    requested: input.requestedApprovalPolicy,
    session: input.candidate,
  });

  const validationOwner = input.validationOwner ?? createAgentSessionValidationOwner(capabilities, sessionId);
  validationOwner.installInputContextGuard(() => {
    input.sessionInteractionOwner?.requireUsable();
    if (input.sessionInteractionOwner?.hasLiveRequests) throwAgentProviderContractError(providerKey, "request_pending",
      "Execution input cannot enter while a session interaction remains unsettled.");
  });
  const { sessionLifetime, contextUsageState, interactionState, outputContext } = validationOwner;
  const { collaborationNodes, collaborationControlNodes, collaborationSpawnReservations } = interactionState;
  // A control can see past unread events. Only the stream advances its own
  // baseline, while subsequent controls can use the newest observed state.
  function currentCollaborationNode(id: string): AgentCollaborationNode | undefined {
    const streamed = collaborationNodes.get(id);
    const controlled = collaborationControlNodes.get(id);
    return controlled !== undefined
      && (streamed === undefined || Date.parse(controlled.updatedAt) >= Date.parse(streamed.updatedAt))
      ? controlled
      : streamed;
  }
  function rememberCollaborationControlNode(node: AgentCollaborationNode): void {
    const observed = collaborationControlNodes.get(node.collaborationId);
    if (observed === undefined || Date.parse(node.updatedAt) >= Date.parse(observed.updatedAt)) {
      collaborationControlNodes.set(node.collaborationId, node);
    }
  }
  const requireUsable = () => { input.sessionInteractionOwner?.requireUsable(); validationOwner.requireUsable(); };
  const environment = validateAgentEnvironmentObservationPort({ providerKey, capability: capabilities.environment.session,
    port: input.candidate.environment, signal: sessionLifetime.signal });
  const closeAttempt: AgentCleanupAttemptSlot = { current: null };
  let closePhase = "provider close";
  let providerClosed = false;
  const delegateProviderMutation = async <Result>(input: {
    readonly operation: AgentProviderDelegatedOperation;
    readonly observer?: () => void;
    readonly invoke: (
      onProviderExecutionStarted: () => void,
      onOutput: (candidate: unknown) => Promise<void>,
    ) => MaybePromise<unknown>;
    readonly observeOutput?: (candidate: unknown) => MaybePromise<void>;
    readonly validate: (candidate: unknown) => Result;
  }): Promise<Result> => {
    let executionStarted = false;
    let callbacksOpen = true;
    const callbacks = new Set<Promise<void>>();
    let callbackFailure: { readonly cause: unknown } | undefined;
    const detachedRefusals = new WeakSet<object>();
    /** The runtime refused an output, or a callback, because the session stopped: the application never accepted it. */
    let refusedByStop = false;
    let capacityCleanupStarted = false;
    const closeOnUsageCapacity = (cause: unknown): void => {
      if (capacityCleanupStarted || !(cause instanceof AgentProviderContractError) || cause.code !== "usage_capacity_exceeded") return;
      capacityCleanupStarted = true;
      // Quiesce before joining callbacks; awaiting close here would join this operation itself.
      // A failed close remains owned for explicit retry, without replacing the delegated error.
      void closeOwned({ reason: "error" }, false).catch(() => {});
    };
    /** The runtime's refusal because the session stopped: it ends the operation as the close did, wherever it is raised. */
    const stoppedRefusal = (): AgentProviderContractError => {
      refusedByStop = true;
      const refusal = refuseAgentDelivery(new AgentProviderContractError(providerKey, "session_closed",
        "The session closed before the application accepted this output.", { cause: sessionLifetime.signal.reason }));
      detachedRefusals.add(refusal);
      return refusal;
    };
    const requireCallbackOwner = (): void => {
      if (!callbacksOpen) throwAgentProviderContractError(providerKey, "invalid_operation_result",
        "Provider operation callback has already settled.");
      if (sessionLifetime.signal.aborted) throw stoppedRefusal();
      // Past the stop, `requireUsable` raises only refusals it creates: a stored failure stops the session first.
      requireUsable();
    };
    const onProviderExecutionStarted = (): void => {
      admitAgentDelivery(() => {
        requireCallbackOwner();
        if (executionStarted) {
          throwAgentProviderContractError(
            providerKey,
            "invalid_operation_result",
            "Provider reported operation execution more than once.",
          );
        }
      });
      executionStarted = true;
      observeAgentReportedExecutionStart(() => input.observer?.(), providerKey, validationOwner.reportApplicationCallbackFailure);
    };
    // Output of a started execution reaches the application until the session stops, even after the operation settled
    // or another operation left the session unusable: only new execution needs a usable session.
    const onOutput = (candidate: unknown): Promise<void> => {
      let entered = false;
      const callback = (async () => {
        admitAgentDelivery(() => {
          if (sessionLifetime.signal.aborted) throw stoppedRefusal();
          if (!executionStarted) {
            throwAgentProviderContractError(
              providerKey,
              "invalid_operation_result",
              "Provider emitted operation output before reporting execution start.",
            );
          }
        });
        entered = true;
        await input.observeOutput?.(candidate);
      })();
      callbacks.add(callback);
      // The runtime's own refusal always reaches the provider; an entered callback's outcome does until the session
      // stops, and is settled first, so a failure that stops the session below still reaches it as that failure. One
      // the stop detached is refused, never acknowledged: the application had not accepted it.
      const delivered = entered ? untilStopped(callback, sessionLifetime.signal).then((outcome) => {
        if (outcome === SESSION_STOPPED) throw stoppedRefusal();
      }) : callback;
      void callback.then(() => { callbacks.delete(callback); }, (cause: unknown) => {
        callbacks.delete(callback);
        callbackFailure ??= { cause };
        closeOnUsageCapacity(cause);
      });
      return delivered;
    };
    try {
      requireUsable();
      let candidate: unknown;
      try { candidate = await input.invoke(onProviderExecutionStarted, onOutput); }
      catch (error) {
        if (executionStarted) closeOnUsageCapacity(error);
        throw error;
      }
      finally {
        callbacksOpen = false;
        await untilStopped(Promise.allSettled(callbacks), sessionLifetime.signal);
      }
      if (callbackFailure !== undefined) throw callbackFailure.cause;
      if (!executionStarted) {
        throwAgentProviderContractError(
          providerKey,
          "invalid_operation_result",
          "Provider completed an operation without reporting execution start.",
        );
      }
      if (!refusedByStop) return input.validate(candidate);
    } catch (error) {
      // Once the stop refused an output or a callback, the session's close ended the operation, whatever the provider
      // then throws, and the application's action did not fail. So did a provider that passes the close on, the reason
      // its signal aborted with included. Only when this operation's own capacity failure began the close does that
      // failure stay its outcome.
      const closeReason = sessionLifetime.signal.aborted ? new WeakSet([sessionLifetime.signal.reason as object]) : undefined;
      const passedOnClose = closeReason !== undefined && carriesOneOf(error, closeReason);
      if (((refusedByStop || passedOnClose) && !capacityCleanupStarted) || carriesOneOf(error, detachedRefusals)) {
        throw sessionLifetime.signal.reason;
      }
      if (!executionStarted) throw error;
      validationOwner.fence();
      closeOnUsageCapacity(error);
      throw new AgentProviderDelegatedOperationError(
        providerKey,
        input.operation,
        error,
      );
    }
    // The provider completed after the runtime refused one of its outputs because the session stopped: the application
    // never accepted that output, so the session's close ended the operation.
    throw sessionLifetime.signal.reason;
  };

  const startTurn = (turnInput: AgentProviderStartTurnInput) => {
    requireUsable();
    throwIfAgentOperationAborted(turnInput.signal);
    const parsedInput = parseAgentTurnRunInput({
      turnId: turnInput.turnId,
      interactionMode: turnInput.interactionMode,
      parts: turnInput.parts,
      ...(turnInput.output === undefined ? {} : { output: turnInput.output }),
      ...(turnInput.summary === undefined ? {} : { summary: turnInput.summary }),
      ...(turnInput.deadlineAt === undefined ? {} : { deadlineAt: turnInput.deadlineAt }),
    });
    assertAgentTurnInputCapability({ capability: capabilities.input, parts: parsedInput.parts, providerKey });
    if (!capabilities.turns.interactionModes.includes(parsedInput.interactionMode)) {
      throwAgentProviderContractError(providerKey, "input_capability_mismatch",
        `Provider ${providerKey} does not support ${parsedInput.interactionMode} turn interaction mode.`);
    }
    const binding = validationOwner.admitTurnOutput(parsedInput.output, Reflect.has(turnInput, "output"));

    const token = validationOwner.reserveExecution();
    try {
      return validationOwner.installCallerExecution(token, { ...parsedInput,
        ...(parsedInput.output === undefined || binding === undefined ? {} : { output: binding.request }),
        ...(turnInput.signal === undefined ? {} : { signal: turnInput.signal }),
        ...(turnInput.onProviderExecutionStarted === undefined ? {} : { onProviderExecutionStarted: turnInput.onProviderExecutionStarted }),
      }, (inputTurn) => input.candidate.startTurn(inputTurn), binding).execution;
    } catch (error) { validationOwner.releaseExecution(token); throw error; }
  };

  const declaredInterruption = input.candidate.interruption;
  const interruption =
    declaredInterruption.kind === "unsupported"
      ? Object.freeze({ kind: "unsupported" as const })
      : Object.freeze({
          kind: "supported" as const,
          interruptTurn: async (
            interruptionInput: AgentProviderInterruptTurnInput,
          ): Promise<AgentProviderTurnInterruptionResult> => {
            requireUsable();
            throwIfAgentOperationAborted(interruptionInput.signal);
            const parsed = parseAgentTurnInterruptionInput({
              turnId: interruptionInput.turnId,
              reason: interruptionInput.reason,
              ...(interruptionInput.requestedAt === undefined
                ? {}
                : { requestedAt: interruptionInput.requestedAt }),
            });
            const targetedActiveTurn =
              validationOwner.activeTurn?.turnId === parsed.turnId ? validationOwner.activeTurn : null;
            const targetedTurn = targetedActiveTurn;
            if (targetedTurn === null || targetedTurn.state.terminal || !targetedTurn.owner.hasEntered()) {
              throwAgentProviderContractError(providerKey, "active_turn_mismatch",
                "Provider interruption does not identify an active turn.");
            }
            interruptionInput.onProviderExecutionStarted?.();
            const settleActiveInterruption = trackActiveTurnOperation(
              targetedActiveTurn,
            );
            targetedTurn.owner.closeInputAdmission();
            try {
              const suspendedRequests = targetedTurn.owner.suspendRequests();
              let result: AgentProviderTurnInterruptionResult;
              try {
                result = validateAgentProviderTurnInterruptionResult(
                  await declaredInterruption.interruptTurn({
                    ...parsed,
                    ...(interruptionInput.signal === undefined
                      ? {}
                      : { signal: interruptionInput.signal }),
                  }),
                  outputContext(parsed.turnId),
                );
              } catch (error) {
                validationOwner.fence();
                throw error;
              } finally {
                // Only the execution's native observations settle its requests.
                suspendedRequests.restore();
              }
              // Dispatch acceptance does not retire the live stream or synthesize native completion.
              return result;
            } finally {
              settleActiveInterruption?.();
            }
          },
        });

  const declaredSteering = input.candidate.steering;
  const steering =
    declaredSteering.kind === "unsupported"
      ? Object.freeze({ kind: "unsupported" as const })
      : Object.freeze({
          kind: "supported" as const,
          steerTurn: async (
            steeringInput: Parameters<typeof declaredSteering.steerTurn>[0],
          ): Promise<AgentTurnSteeringResult> => {
            requireUsable();
            throwIfAgentOperationAborted(steeringInput.signal);
            if (Reflect.has(steeringInput, "output")) {
              throwAgentProviderContractError(providerKey, "structured_output_scope_mismatch",
                "Steering cannot change a turn's structured-output request.");
            }
            const turnId = parseAgentTurnId(steeringInput.turnId);
            if (
              validationOwner.activeTurn?.turnId !== turnId ||
              !validationOwner.activeTurn.owner.hasEntered() ||
              validationOwner.activeTurn.state.terminal ||
              validationOwner.activeTurn.pendingRequests.size > 0
            ) {
              throwAgentProviderContractError(
                providerKey,
                "active_turn_mismatch",
                "Provider steering does not identify a running turn.",
              );
            }
            const content = parseAgentTurnInputContent({
              parts: steeringInput.parts,
              ...(steeringInput.summary === undefined
                ? {}
                : { summary: steeringInput.summary }),
            });
            assertAgentTurnInputCapability({
              capability:
                capabilities.turns.steer.kind === "supported"
                  ? capabilities.turns.steer.input
                  : capabilities.input,
              parts: content.parts,
              providerKey,
            });
            steeringInput.onProviderExecutionStarted?.();
            const targetedActiveTurn = validationOwner.activeTurn;
            const settleSteering = trackActiveTurnOperation(targetedActiveTurn);
            try {
              try {
                const result = validateAgentTurnSteeringResult(
                  await declaredSteering.steerTurn({
                    turnId,
                    ...content,
                    ...(steeringInput.signal === undefined
                      ? {}
                      : { signal: steeringInput.signal }),
                  }),
                  providerKey,
                );
                if (result.status === "delivery_uncertain") validationOwner.fence();
                return result;
              } catch (error) {
                validationOwner.fence();
                throw new AgentProviderDelegatedOperationError(
                  providerKey,
                  "steer_turn",
                  error,
                );
              }
            } finally {
              settleSteering?.();
            }
          },
        });

  const declaredConfiguration = input.candidate.configuration;
  const configuration =
    declaredConfiguration.kind === "managed"
      ? Object.freeze({ kind: "managed" as const })
      : Object.freeze({
          kind: "selectable" as const,
          listConfiguration: async (
            listInput: Parameters<typeof declaredConfiguration.listConfiguration>[0] = {},
          ) => {
            requireUsable();
            throwIfAgentOperationAborted(listInput.signal);
            return validateAgentConfigurationCatalogForCapabilities(
              capabilities,
              await declaredConfiguration.listConfiguration(
                listInput.signal === undefined ? {} : { signal: listInput.signal },
              ),
            );
          },
          applyConfigurationSelection: async (
            configurationInput: AgentProviderApplyConfigurationSelectionInput,
          ): Promise<AgentProviderOperationResult> => {
            requireUsable();
            throwIfAgentOperationAborted(configurationInput.signal);
            const catalog = validateAgentConfigurationCatalogForCapabilities(
              capabilities,
              await declaredConfiguration.listConfiguration(
                configurationInput.signal === undefined
                  ? {}
                  : { signal: configurationInput.signal },
              ),
            );
            let selection;
            try {
              selection = parseAgentConfigurationSelectionFor(
                catalog,
                configurationInput.selection,
              );
            } catch {
              return throwAgentProviderContractError(
                providerKey,
                "configuration_value_unsupported",
                "Configuration selection is stale or outside the offered catalog.",
              );
            }
            return delegateProviderMutation({
              operation: "apply_configuration",
              observer: configurationInput.onProviderExecutionStarted,
              invoke: (onProviderExecutionStarted) =>
                declaredConfiguration.applyConfigurationSelection({
                  selection,
                  onProviderExecutionStarted,
                  ...(configurationInput.signal === undefined
                    ? {}
                    : { signal: configurationInput.signal }),
                }),
              validate: (candidate) =>
                validateAgentProviderOperationResult(
                  candidate as AgentProviderOperationResult,
                  outputContext(),
                ),
            });
          },
        });

  const declaredOperations = input.candidate.operations;
  const operations =
    declaredOperations.kind === "unsupported"
      ? Object.freeze({ kind: "unsupported" as const })
      : Object.freeze({
          kind: "supported" as const,
          listOperations: async (
            listInput: Parameters<typeof declaredOperations.listOperations>[0] = {},
          ) => {
            requireUsable();
            throwIfAgentOperationAborted(listInput.signal);
            return validateAgentOperationCatalogForCapabilities(
              capabilities,
              await declaredOperations.listOperations(
                listInput.signal === undefined ? {} : { signal: listInput.signal },
              ),
            );
          },
          invokeOperation: async (
            operationInput: AgentProviderInvokeOperationInput,
          ) => {
            requireUsable();
            throwIfAgentOperationAborted(operationInput.signal);
            const settle = validationOwner.sessionAdmission.trackOperation();
            const callerSignal = operationInput.signal;
            const signal = callerSignal === undefined ? sessionLifetime.signal
              : callerSignalBeside(callerSignal, [sessionLifetime.signal], sessionLifetime.signal);
            operationInput = { ...operationInput, signal };
            try {
              let invocation: AgentOperationInvocation;
              let observationTurnId: AgentTurnId;
              try {
                invocation = parseAgentOperationInvocation(operationInput.invocation);
                observationTurnId = parseAgentTurnId(
                  operationInput.observationTurnId,
                );
              } catch {
                return throwAgentProviderContractError(
                  providerKey,
                  "input_operation_mismatch",
                  "Operation invocation is invalid.",
                );
              }
              const catalog = validateAgentOperationCatalogForCapabilities(
                capabilities,
                await declaredOperations.listOperations(
                  operationInput.signal === undefined
                    ? {}
                    : { signal: operationInput.signal },
                ),
              );
              const descriptor = catalog.operations.find(
                (operation) => operation.operationId === invocation.operationId,
              );
              if (descriptor === undefined) {
                return throwAgentProviderContractError(
                  providerKey,
                  "input_operation_mismatch",
                  "Operation invocation does not identify an offered operation.",
                );
              }
              try {
                invocation = parseAgentOperationInvocationFor(
                  descriptor,
                  invocation,
                );
              } catch {
                return throwAgentProviderContractError(
                  providerKey,
                  "input_operation_mismatch",
                  "Operation invocation is stale or outside the offered descriptor.",
                );
              }
              const existing = interactionState.operationInvocations.get(
                invocation.invocationId,
              );
              if (existing !== undefined) {
                if (JSON.stringify(existing.invocation) !== JSON.stringify(invocation)) {
                  return throwAgentProviderContractError(
                    providerKey,
                    "input_operation_mismatch",
                    "Operation invocation ID was reused with conflicting input.",
                  );
                }
                if (
                  descriptor.idempotency === "required"
                  && existing.result !== undefined
                ) {
                  return existing.result;
                }
                return throwAgentProviderContractError(
                  providerKey,
                  "input_operation_mismatch",
                  "Operation invocation ID is already active or is not replayable.",
                );
              }
              requireUsable();
              signal.throwIfAborted();
              const reservation = descriptor.timing === "idle_session" && descriptor.executionMode === "immediate"
                ? validationOwner.reserveExecution() : undefined;
              const trackedInvocation: TrackedAgentOperationInvocation = {
                invocation,
              };
              const observationState: AgentTurnSequenceState = {
                fileChangeMode: capabilities.output.fileChanges,
                observedItems: new Map(),
                proposedPlans: new Map(),
                generatedResourceIds: new Set(),
                started: true,
                terminal: false,
                finalDiffObserved: false,
              };
              interactionState.operationInvocations.set(
                invocation.invocationId,
                trackedInvocation,
              );
              const report = validationOwner.reportApplicationCallbackFailure;
              // An item the provider can no longer end ends as canceled, with the details the application last received.
              const receive = operationInput.onOutput === undefined ? undefined : trackOpenOperationItems({
                hold: validationOwner.holdOpenOperationItems,
                complete(item) {
                  const completion = createAgentEventOutput({ ...item, type: "item.completed",
                    occurredAt: new Date().toISOString(), payload: { ...item.payload, status: "canceled" } });
                  void (async () => operationInput.onOutput?.(completion))().catch(() => {
                    if (report === undefined) publishAgentApplicationCallbackDiagnostic("runtime_completion_rejected", "onOutput", providerKey);
                    else reportAgentApplicationCallbackFailure(report, "onOutput");
                  });
                },
              });
              try {
                const result = await delegateProviderMutation({
                  operation: "invoke_operation",
                  observer: operationInput.onProviderExecutionStarted,
                  invoke: (onProviderExecutionStarted, onOutput) =>
                    declaredOperations.invokeOperation({
                      invocation,
                      observationTurnId,
                      onProviderExecutionStarted,
                      onOutput,
                      ...(operationInput.signal === undefined
                        ? {}
                        : { signal: operationInput.signal }),
                    }),
                  observeOutput: async (candidate) => {
                    const output = admitAgentDelivery(() => {
                      const validated = validateAgentProviderOutputForContext(
                        candidate as AgentProviderOutput,
                        {
                          ...outputContext(observationTurnId),
                          operationInvocationId: invocation.invocationId,
                        },
                      );
                      observeSessionOperationOutput({
                        capabilities,
                        providerKey,
                        output: validated,
                        state: observationState,
                        contextUsageState,
                        interactionState,
                      });
                      return validated;
                    });
                    receive?.(output);
                    const delivered = (async () => operationInput.onOutput?.(output))();
                    const observed = report === undefined ? delivered : delivered.catch(() => {
                      reportAgentApplicationCallbackFailure(report, "onOutput");
                    });
                    await (callerSignal === undefined ? observed : untilStopped(observed, callerSignal));
                  },
                  validate: (candidate) => {
                    const result = validateAgentOperationResultTransition({
                      providerKey,
                      candidate: validateAgentOperationResultForInvocation(
                        providerKey,
                        descriptor,
                        invocation,
                        candidate,
                      ),
                      previous: interactionState.operationResults.get(
                        invocation.invocationId,
                      ),
                    });
                    interactionState.operationResults.set(
                      result.invocationId,
                      result,
                    );
                    return result;
                  },
                });
                trackedInvocation.result = result;
                return result;
              } catch (error) {
                if (!(error instanceof AgentProviderDelegatedOperationError)) {
                  interactionState.operationInvocations.delete(
                    invocation.invocationId,
                  );
                }
                throw error;
              } finally {
                if (reservation !== undefined) validationOwner.releaseExecution(reservation);
              }
            } finally { settle(); }
          },
        });

  const declaredManagedContent = input.candidate.managedContent;
  const managedContent =
    declaredManagedContent.kind === "unsupported"
      ? Object.freeze({ kind: "unsupported" as const })
      : Object.freeze({
          kind: "supported" as const,
          listManagedContent: async (
            listInput: Parameters<typeof declaredManagedContent.listManagedContent>[0] = {},
          ) => {
            requireUsable();
            throwIfAgentOperationAborted(listInput.signal);
            return validateAgentManagedContentCatalogForCapabilities(
              capabilities,
              await declaredManagedContent.listManagedContent(
                listInput.signal === undefined ? {} : { signal: listInput.signal },
              ),
            );
          },
        });

  const declaredCollaboration = input.candidate.collaboration;
  const collaboration =
    declaredCollaboration.kind === "unsupported"
      ? Object.freeze({ kind: "unsupported" as const })
      : Object.freeze({
          kind: "supported" as const,
          spawnCollaboration: async (
            collaborationInput: AgentProviderSpawnCollaborationInput,
          ) => {
            requireUsable();
            throwIfAgentOperationAborted(collaborationInput.signal);
            let spawn;
            try {
              spawn = parseAgentCollaborationSpawnInput(collaborationInput.spawn);
            } catch {
              return throwAgentProviderContractError(
                providerKey,
                "input_operation_mismatch",
                "Collaboration spawn input is invalid.",
              );
            }
            const capability = capabilities.collaboration;
            if (
              capability.kind !== "supported"
              || !capability.controlActions.includes("spawn")
              || !capability.roles.includes(spawn.role)
              || collaborationNodes.has(spawn.collaborationId)
              || collaborationSpawnReservations.has(spawn.collaborationId)
            ) {
              return throwAgentProviderContractError(
                providerKey,
                "input_capability_mismatch",
                "Collaboration spawn is outside the provider's declared capability.",
              );
            }
            const observedParent = spawn.parentCollaborationId === undefined
              ? undefined
              : currentCollaborationNode(spawn.parentCollaborationId);
            const admission = evaluateCollaborationGraphAdmission({
              capability,
              candidate: {
                collaborationId: spawn.collaborationId,
                rootCollaborationId:
                  observedParent?.rootCollaborationId ?? spawn.collaborationId,
                ...(spawn.parentCollaborationId === undefined
                  ? {}
                  : { parentCollaborationId: spawn.parentCollaborationId }),
                active: true,
              },
              nodes: new Map([...collaborationNodes].map(([id, node]) => [id, currentCollaborationNode(id) ?? node])),
              reservations: collaborationSpawnReservations,
            });
            if (admission.kind === "conflict") {
              return throwAgentProviderContractError(
                providerKey,
                "input_operation_mismatch",
                "Collaboration parent is unavailable in the canonical graph.",
              );
            }
            if (admission.kind === "capacity_exceeded") {
              return throwAgentProviderContractError(
                providerKey,
                "input_capability_mismatch",
                "Collaboration graph limit would be exceeded.",
              );
            }
            const parent = admission.parent;
            collaborationSpawnReservations.set(
              spawn.collaborationId,
              Object.freeze({
                createdAt: Date.parse(spawn.createdAt),
                ...(spawn.parentCollaborationId === undefined
                  ? {}
                  : { parentCollaborationId: spawn.parentCollaborationId }),
              }),
            );
            try {
              const node = await delegateProviderMutation({
                operation: "spawn_collaboration",
                observer: collaborationInput.onProviderExecutionStarted,
                invoke: (onProviderExecutionStarted) =>
                  declaredCollaboration.spawnCollaboration({
                    spawn,
                    onProviderExecutionStarted,
                    ...(collaborationInput.signal === undefined
                      ? {}
                      : { signal: collaborationInput.signal }),
                  }),
                validate: (candidate) => {
                  const node = validateAgentCollaborationNodeForCapabilities({
                    capabilities,
                    isUsageScopeAdmitted: interactionState.tokenUsage.hasScope,
                    candidate,
                  });
                  if (!matchesCollaborationSpawnIdentity(node, {
                    ...spawn, rootCollaborationId: parent?.rootCollaborationId ?? spawn.collaborationId,
                  })) {
                    return throwAgentProviderContractError(
                      providerKey,
                      "output_collaboration_mismatch",
                      "Provider collaboration node does not match the spawn input.",
                    );
                  }
                  return node;
                },
              });
              if (!collaborationNodes.has(node.collaborationId)) {
                collaborationNodes.set(node.collaborationId, node);
              }
              rememberCollaborationControlNode(node);
              collaborationSpawnReservations.delete(spawn.collaborationId);
              return node;
            } catch (error) {
              if (!(error instanceof AgentProviderDelegatedOperationError)) {
                collaborationSpawnReservations.delete(spawn.collaborationId);
              }
              throw error;
            }
          },
          controlCollaboration: async (
            collaborationInput: AgentProviderControlCollaborationInput,
          ) => {
            requireUsable();
            throwIfAgentOperationAborted(collaborationInput.signal);
            let control;
            try {
              control = parseAgentCollaborationControlInput(
                collaborationInput.control,
              );
            } catch {
              return throwAgentProviderContractError(
                providerKey,
                "input_operation_mismatch",
                "Collaboration control input is invalid.",
              );
            }
            const capability = capabilities.collaboration;
            const previous = currentCollaborationNode(control.collaborationId);
            if (
              capability.kind !== "supported"
              || !capability.controlActions.includes(control.action)
              || previous === undefined
            ) {
              return throwAgentProviderContractError(
                providerKey,
                "input_capability_mismatch",
                "Collaboration control is outside the observed graph or declared capability.",
              );
            }
            const terminal = ["completed", "failed", "canceled"].includes(
              previous.status,
            );
            if (control.action === "close" && previous.closedAt !== undefined) {
              return previous;
            }
            if (
              (control.action === "close" && !terminal)
              || (control.action === "stop" && terminal)
              || (control.action === "steer" && terminal)
              || (control.action !== "inspect" && previous.closedAt !== undefined)
            ) {
              return throwAgentProviderContractError(
                providerKey,
                "input_capability_mismatch",
                "Collaboration control is unavailable in the current lifecycle state.",
              );
            }
            const node = await delegateProviderMutation({
              operation: "control_collaboration",
              observer: collaborationInput.onProviderExecutionStarted,
              invoke: (onProviderExecutionStarted) =>
                declaredCollaboration.controlCollaboration({
                  control,
                  onProviderExecutionStarted,
                  ...(collaborationInput.signal === undefined
                    ? {}
                    : { signal: collaborationInput.signal }),
                }),
              validate: (candidate) => {
                const validated = validateAgentCollaborationNodeForCapabilities({
                  capabilities,
                  isUsageScopeAdmitted: interactionState.tokenUsage.hasScope,
                  candidate,
                  previous,
                });
                if (
                  (control.action === "stop" && validated.status !== "canceled")
                  || (
                    control.action === "close"
                    && (
                      validated.status !== previous.status
                      || validated.closedAt === undefined
                    )
                  )
                ) {
                  return throwAgentProviderContractError(
                    providerKey,
                    "output_collaboration_mismatch",
                    "Provider collaboration result does not settle the requested control action.",
                  );
                }
                return validated;
              },
            });
            rememberCollaborationControlNode(node);
            return node;
          },
        });

  function validateGeneratedResourceInspection(
    candidate: unknown,
    resourceId: string,
  ): AgentGeneratedResourceInspection {
    if (
      candidate === null
      || typeof candidate !== "object"
      || !hasExactOwnKeys(candidate, [
        "descriptor",
        ...("candidate" in candidate ? ["candidate"] : []),
      ])
    ) {
      return throwAgentProviderContractError(
        providerKey,
        "output_resource_mismatch",
        "Provider returned an invalid generated-resource inspection.",
      );
    }
    const rawInspection = candidate as Readonly<{
      descriptor?: unknown;
      candidate?: unknown;
    }>;
    const descriptor = validateAgentGeneratedResourceForCapabilities({
      capabilities,
      candidate: rawInspection.descriptor,
      expectedResourceId: resourceId,
      previous: interactionState.generatedResources.get(resourceId),
    });
    const hasCandidate = Object.prototype.hasOwnProperty.call(
      rawInspection,
      "candidate",
    );
    if ((descriptor.status === "available") !== hasCandidate) {
      return throwAgentProviderContractError(
        providerKey,
        "output_resource_mismatch",
        "Exactly available generated resources must include owned artifact bytes.",
      );
    }
    if (!hasCandidate) return Object.freeze({ descriptor });

    let artifactCandidate: AgentArtifactCandidate;
    try {
      artifactCandidate = createAgentArtifactCandidate(
        rawInspection.candidate as AgentArtifactCandidate,
      );
    } catch {
      return throwAgentProviderContractError(
        providerKey,
        "output_resource_mismatch",
        "Provider returned invalid generated-resource artifact bytes.",
      );
    }
    const artifact = artifactCandidate.descriptor;
    const expectedArtifactKind = descriptor.kind === "image" ? "image" : "file";
    if (
      artifactCandidate.delivery !== "required_before_reference"
      || artifact.artifactId !== descriptor.artifactId
      || artifact.kind !== expectedArtifactKind
      || artifact.displayName !== descriptor.displayName
      || artifact.mediaType !== descriptor.mediaType
      || artifact.byteSize !== descriptor.byteSize
      || artifact.digest?.algorithm !== "sha256"
      || artifact.digest?.value !== descriptor.sha256
      || artifact.summary !== descriptor.summary
    ) {
      return throwAgentProviderContractError(
        providerKey,
        "output_resource_mismatch",
        "Generated-resource metadata does not match its immutable artifact candidate.",
      );
    }
    return Object.freeze({ descriptor, candidate: artifactCandidate });
  }

  const declaredGeneratedResources = input.candidate.generatedResources;
  const generatedResources =
    declaredGeneratedResources.kind === "unsupported"
      ? Object.freeze({ kind: "unsupported" as const })
      : Object.freeze({
          kind: "supported" as const,
          getGeneratedResource: async (
            resourceInput: AgentProviderGetGeneratedResourceInput,
          ) => {
            requireUsable();
            throwIfAgentOperationAborted(resourceInput.signal);
            const resourceId = parseAgentGeneratedResourceId(
              resourceInput.resourceId,
            );
            const inspection = validateGeneratedResourceInspection(
              await declaredGeneratedResources.getGeneratedResource({
                resourceId,
                ...(resourceInput.signal === undefined
                  ? {}
                  : { signal: resourceInput.signal }),
              }),
              resourceId,
            );
            interactionState.generatedResources.set(
              inspection.descriptor.resourceId,
              inspection.descriptor,
            );
            return inspection;
          },
        });

  // The provider observes one shared wait. An abort releases only the caller that supplied it.
  const closeCallers: CloseCallers = { waiting: 0, observation: undefined };

  const closeOwned = (closeInput: AgentProviderCloseSessionInput, explicit: boolean): Promise<AgentCleanupOutcome> => {
    const { signal, ...providerClose } = closeInput;
    const callerWait = explicit ? waitForCloseCaller(closeCallers, signal) : (attempt: Promise<AgentCleanupOutcome>) => attempt;
    if (validationOwner.closed && !input.sessionInteractionOwner) return callerWait(Promise.resolve(undefined));
    const owedNow = () => agentCleanupOwed([`session close: ${closePhase}`]);
    // A call that would start an attempt checks its own input; one that joins an attempt under way never does.
    const validate = () => {
      throwIfAgentOperationAborted(signal);
      validateCloseReason(closeInput.reason);
    };
    let closingTurn: AgentSessionValidationOwner["activeTurn"] = null;
    let firstRun = true;
    const cleanup = async (): Promise<AgentCleanupOutcome> => {
      // An automatic close's first run waits as the runtime's own, until an explicit caller that joined it leaves, so
      // that caller's departure reaches the provider through the same observation.
      let ownWait = firstRun && !explicit;
      const trackWait = firstRun || closeCallers.waiting > 0;
      firstRun = false;
      while (!providerClosed) {
        closePhase = "provider close";
        const observer = trackWait ? new AbortController() : undefined;
        let outcome: AgentCleanupOutcome;
        try {
          // Native cleanup begins with a live observer even if everyone left during the stop.
          const work = input.candidate.close(observer ? { ...providerClose, signal: observer.signal } : providerClose);
          closeCallers.observation = observer;
          if (closeCallers.waiting === 0 && !ownWait) observer?.abort();
          ownWait = false;
          outcome = parseAgentCleanupOutcome(providerKey, await work);
        } catch (error) {
          if (!observer?.signal.aborted || error !== observer.signal.reason) throw error;
          outcome = owedNow();
        } finally {
          closeCallers.observation = undefined;
        }
        if (outcome) {
          // A caller may have joined after the previous wait departed. Rejoin through the provider's cleanup owner.
          if (observer?.signal.aborted && closeCallers.waiting > 0) continue;
          return outcome;
        }
        providerClosed = true;
      }
      closePhase = "session work";
      await input.sessionInteractionOwner?.join();
      await closingTurn?.owner.join();
      await validationOwner.sessionAdmission.joinOperations();
      closePhase = "host binding release";
      await input.hostBindingLease?.release();
      validationOwner.completeClose();
      closingTurn?.owner.confirmSessionClosed();
      return undefined;
    };
    const stop = () => {
      validationOwner.fence();
      closingTurn ??= validationOwner.activeTurn;
      validationOwner.stop();
      input.hostBindingLease?.stop();
      closingTurn?.owner.stop(createAgentRuntimeSessionCloseReason("The provider session was closed.", sessionLifetime.signal), "closed");
      validationOwner.completeOpenOperationItems();
    };
    // A caller that already left takes nothing from the attempt, so the interaction failure stays for one that waits.
    return callerWait(input.sessionInteractionOwner
      ? input.sessionInteractionOwner.close(cleanup, explicit && !signal?.aborted, stop, validate)
      : enterCleanupAttempt(closeAttempt, { validate, expired: owedNow, run: cleanup, begin: stop }));
  };

  const close = (closeInput: AgentProviderCloseSessionInput): Promise<AgentCleanupOutcome> => closeOwned(closeInput, true);
  const automaticClose = () => closeOwned({ reason: "error" }, false).then((outcome) => {
    if (outcome) throw new AgentCleanupOwedError(outcome);
  });
  validationOwner.installClose(automaticClose);
  input.sessionInteractionOwner?.installClose(automaticClose);

  const validated: AgentProviderSession = Object.freeze({
    binding,
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
    startTurn,
    interruption,
    steering,
    configuration,
    operations,
    managedContent,
    environment,
    collaboration,
    generatedResources,
    close,
  });
  sessionUsability.set(validated, () => {
    try {
      requireUsable();
      return true;
    } catch {
      return false;
    }
  });
  return validated;
}

/** The explicit close callers still waiting on a session's shared close attempt, and the provider's one observation of it. */
interface CloseCallers {
  waiting: number;
  observation: AbortController | undefined;
}

/**
 * One explicit close caller's own wait. It starts before the caller enters or joins the session's shared close attempt,
 * so the provider's close begins observed, and returns how the caller receives that attempt. Only this caller's signal
 * ends this wait: its abort rejects the caller at once with the signal's reason, while the attempt runs on within its
 * step's deadline and the remaining callers wait for its outcome. When the last caller leaves, the provider's shared
 * observation ends. A caller whose signal had already aborted has no wait to keep: it still enters, joining an attempt
 * under way without changing it, and rejects at once with its reason, whatever the attempt or a completed close returns.
 */
function waitForCloseCaller(callers: CloseCallers, signal: AbortSignal | undefined):
  (attempt: Promise<AgentCleanupOutcome>) => Promise<AgentCleanupOutcome> {
  if (signal?.aborted) {
    let reason: unknown;
    try { throwIfAgentOperationAborted(signal); } catch (error) { reason = error; }
    return (attempt) => {
      void attempt.catch(() => {});
      return Promise.reject(reason);
    };
  }
  callers.waiting += 1;
  const departed = signal && Promise.withResolvers<never>();
  let waiting = true;
  const leave = () => {
    if (!waiting) return;
    waiting = false;
    signal?.removeEventListener("abort", abort);
    callers.waiting -= 1;
    if (callers.waiting === 0) callers.observation?.abort();
  };
  const abort = () => {
    leave();
    try { throwIfAgentOperationAborted(signal); } catch (error) { departed?.reject(error); }
  };
  signal?.addEventListener("abort", abort, { once: true });
  return (attempt) => (departed ? new Promise<AgentCleanupOutcome>((resolve, reject) => {
    attempt.then(resolve, reject);
    departed.promise.then(resolve, reject);
  }) : attempt).finally(leave);
}

/** Whether `error`, its causes or its aggregated errors hold one of `values`, by identity. */
function carriesOneOf(error: unknown, values: WeakSet<object>, depth = 0): boolean {
  if (error === null || typeof error !== "object" || depth > 8) return false;
  if (values.has(error)) return true;
  if (error instanceof AggregateError && error.errors.some((entry: unknown) => carriesOneOf(entry, values, depth + 1))) return true;
  return error instanceof Error && carriesOneOf(error.cause, values, depth + 1);
}

export async function closeRejectedAgentProviderSession(
  session: AgentProviderSession | null,
  error: unknown,
  hostBinding?: Readonly<{ providerKey: AgentProviderKey; lease: AgentHostBindingLease }>,
  opening?: Readonly<{ providerKey: AgentProviderKey; input: object }>,
  interactions?: SessionInteractionOwner,
): Promise<never> {
  if (!session) throw error;
  hostBinding?.lease.stop();
  interactions?.stop();
  let providerClosed = false;
  const cleanup = async (): Promise<void> => {
    if (!providerClosed) {
      if (typeof session.close !== "function") {
        throw new TypeError("Rejected provider session has no callable close port.");
      }
      const closed = await session.close({ reason: "contract_rejected" });
      const providerKey = opening?.providerKey ?? hostBinding?.providerKey;
      if (providerKey !== undefined) requireAgentCleanupComplete(parseAgentCleanupOutcome(providerKey, closed));
      else if (closed !== undefined) throw new Error("Rejected provider session cleanup is still owed.");
      providerClosed = true;
    }
    await interactions?.join();
    await hostBinding?.lease.release();
  };
  const closeAgain = async () => { if (interactions) requireAgentCleanupComplete(await interactions.close(cleanup, false)); else await cleanup(); };
  try {
    await closeAgain();
  } catch (cleanupError) {
    if (hostBinding) {
      const retained = createAgentHostBindingCleanupError({
        providerKey: hostBinding.providerKey,
        lease: hostBinding.lease,
        errors: [error, cleanupError],
        retryCleanup: closeAgain,
      });
      throw opening ? associateAgentSessionCleanupError(retained, opening.input) : retained;
    }
    if (opening) throw associateAgentSessionCleanupError(new AgentProviderSessionCleanupError({
      providerKey: opening.providerKey, errors: [error, cleanupError],
      retryCleanup: closeAgain,
    }), opening.input);
    throw new AggregateError(
      [error, cleanupError],
      "Provider returned an invalid session and cleanup failed.",
    );
  }
  throw error;
}

interface BindingTracker {
  readonly observe: AgentSessionBindingCreatedObserver;
  readonly requireMatch: (binding: AgentSessionBinding) => void;
}

function bindingTracker(input: {
  readonly providerKey: AgentProviderKey;
  readonly observer: AgentSessionBindingCreatedObserver;
  readonly sourceBinding?: AgentSessionBinding;
  readonly interactions?: SessionInteractionOwner;
  readonly reportApplicationCallbackFailure?: ApplicationCallbackReporter | undefined;
}): BindingTracker {
  let observed: AgentSessionBinding | null = null;
  return {
    observe(candidate) {
      const binding = admitAgentDelivery(() => {
        if (observed) {
          throwAgentProviderContractError(
            input.providerKey,
            "binding_callback_repeated",
            "Provider reported session binding creation more than once.",
          );
        }
        let parsed: AgentSessionBinding;
        try {
          parsed = parseAgentSessionBinding(candidate);
        } catch {
          throwAgentProviderContractError(
            input.providerKey,
            "invalid_binding",
            "Provider reported an invalid binding.",
          );
        }
        if (
          input.sourceBinding &&
          matchesAgentSessionBinding(parsed, input.sourceBinding)
        ) {
          throwAgentProviderContractError(
            input.providerKey,
            "branch_binding_reused",
            "Provider branch reused its source binding.",
          );
        }
        return parsed;
      });
      observed = binding;
      try {
        input.interactions?.bind();
        return observeAgentAcknowledgement(() => input.observer(binding), input.providerKey, "onBindingCreated", input.reportApplicationCallbackFailure);
      }
      catch (cause) { input.interactions?.fail(cause); throw cause; }
    },
    requireMatch(binding) {
      if (!observed) {
        throwAgentProviderContractError(
          input.providerKey,
          "binding_callback_missing",
          "Provider did not report binding creation before returning a session.",
        );
      }
      if (!matchesAgentSessionBinding(observed, binding)) {
        throwAgentProviderContractError(
          input.providerKey,
          "binding_callback_mismatch",
          "Provider returned a different binding than it reported.",
        );
      }
    },
  };
}

export async function openIdentityCreatingAgentProviderSession(input: {
  readonly capabilities: AgentCapabilities;
  readonly sessionId: AgentSessionId;
  readonly observer: AgentSessionBindingCreatedObserver;
  readonly requestedApprovalPolicy?: AgentApprovalPolicy;
  readonly sourceBinding?: AgentSessionBinding;
  readonly hostBindingLease?: AgentHostBindingLease;
  readonly openingInput?: object;
  readonly sessionInteractionOwner?: SessionInteractionOwner;
  readonly validationOwner?: AgentSessionValidationOwner;
  readonly open: (
    observer: AgentSessionBindingCreatedObserver,
  ) => MaybePromise<AgentProviderSession>;
}): Promise<AgentProviderSession> {
  const tracker = bindingTracker({
    providerKey: input.capabilities.providerKey,
    observer: input.observer,
    reportApplicationCallbackFailure: input.validationOwner?.reportApplicationCallbackFailure,
    ...(input.sessionInteractionOwner === undefined ? {} : { interactions: input.sessionInteractionOwner }),
    ...(input.sourceBinding === undefined
      ? {}
      : { sourceBinding: input.sourceBinding }),
  });
  let candidate: AgentProviderSession | null = null;
  try {
    candidate = await input.open(tracker.observe);
    tracker.requireMatch(parseAgentSessionBinding(candidate.binding));
    const session = validateAgentProviderSession({
      capabilities: input.capabilities,
      sessionId: input.sessionId,
      candidate,
      ...(input.requestedApprovalPolicy === undefined ? {} : { requestedApprovalPolicy: input.requestedApprovalPolicy }),
      ...(input.validationOwner === undefined ? {} : { validationOwner: input.validationOwner }),
      ...(input.sessionInteractionOwner === undefined ? {} : { sessionInteractionOwner: input.sessionInteractionOwner }),
      ...(input.hostBindingLease === undefined ? {} : { hostBindingLease: input.hostBindingLease }),
      ...(input.sourceBinding === undefined
        ? {}
        : { sourceBinding: input.sourceBinding }),
    });
    tracker.requireMatch(session.binding);
    input.sessionInteractionOwner?.adopt();
    return session;
  } catch (error) {
    return closeRejectedAgentProviderSession(candidate, error,
      input.hostBindingLease === undefined ? undefined : {
        providerKey: input.capabilities.providerKey, lease: input.hostBindingLease,
      }, input.openingInput === undefined ? undefined : { providerKey: input.capabilities.providerKey, input: input.openingInput }, input.sessionInteractionOwner);
  }
}

// ------------------------------------------------------------------------------------------------
