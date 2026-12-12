// ------------------------------------------------------------------------------------------------
//                outputValidation.ts - Capability-scoped provider output validation - Dependencies: protocol, outputs
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_EVENT_BYTES_LIMIT,
  agentProtocolSerializedJsonBytes,
  parseAgentError,
  parseAgentEvent,
  safeParseAgentUsageObservedEvent,
  type AgentAuthenticationFlow,
  type AgentCapabilities,
  type AgentCollaborationId,
  type AgentContentStreamKind,
  type AgentEvent,
  type AgentGeneratedResourceId,
  type AgentItemKind,
  type AgentOperationInvocationId,
  type AgentProviderKey,
  type AgentSessionId,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";

import { isAgentAuthenticationInteractionForFlow } from "./authentication/validation.js";
import { throwAgentProviderContractError } from "./contractErrors.js";
import {
  validateAgentProviderOutput,
  type AgentProviderOutput,
} from "./outputs.js";
import type { AgentProviderOperationResult } from "./sessions.js";
import type { AgentStructuredOutputBinding } from "./structuredOutput/admission.js";
import { validateAgentStructuredOutputResult } from "./structuredOutput/validation.js";
import { isTokenUsageObservationDeclared } from "./usage/capability.js";
import { classifyTokenUsageEventIssues } from "./usage/ledger.js";

// ------------------------------------------------------------------------------------------------
//                Validation Context
// ------------------------------------------------------------------------------------------------

export interface AgentProviderOutputValidationContext {
  readonly capabilities: AgentCapabilities;
  readonly providerKey: AgentProviderKey;
  readonly sessionId?: AgentSessionId;
  readonly turnId?: AgentTurnId;
  readonly authenticationAttemptId?: string;
  readonly authenticationFlow?: AgentAuthenticationFlow;
  readonly operationInvocationId?: AgentOperationInvocationId;
  readonly collaborationId?: AgentCollaborationId;
  readonly generatedResourceId?: AgentGeneratedResourceId;
  readonly structuredOutputBinding?: AgentStructuredOutputBinding;
}

function unsupportedCapabilitySemantic(value: never): never {
  throw new TypeError(
    `Unsupported Agent Protocol capability semantic: ${String(value)}.`,
  );
}

function isItemKindCapabilitySupported(
  capabilities: AgentCapabilities,
  itemKind: AgentItemKind,
): boolean {
  switch (itemKind) {
    case "plan":
      return capabilities.output.plans;
    case "file_change":
      return capabilities.output.fileChanges === "structured";
    case "collaboration_tool_call":
      return capabilities.collaboration.kind === "supported";
    case "user_message":
    case "assistant_message":
    case "reasoning":
    case "command_execution":
    case "mcp_tool_call":
    case "dynamic_tool_call":
    case "web_search":
    case "browser_action":
    case "computer_action":
    case "image_view":
    case "review":
    case "context_compaction":
    case "unknown":
      return true;
  }
  return unsupportedCapabilitySemantic(itemKind);
}

function isContentStreamCapabilitySupported(
  capabilities: AgentCapabilities,
  streamKind: AgentContentStreamKind,
): boolean {
  switch (streamKind) {
    case "plan_text":
      return capabilities.output.plans;
    case "file_change_output":
      return capabilities.output.fileChanges === "structured";
    case "assistant_text":
    case "reasoning_text":
    case "reasoning_summary":
    case "command_output":
    case "unknown":
      return true;
  }
  return unsupportedCapabilitySemantic(streamKind);
}

function isApprovalRequestCapabilitySupported(
  capabilities: AgentCapabilities,
  event: Extract<AgentEvent, { readonly type: "request.opened" }>,
): boolean {
  const request = event.payload.request;
  if (request.requestKind !== "approval") return false;
  const capability = capabilities.requests.approval;
  return capability.kind === "supported"
    && request.options.every(({ consequence }) =>
      consequence.kind === "provider_managed_remembrance"
        ? capability.providerManagedRemembrance
        : capability.modes.some(
            (mode) =>
              mode.persistence === consequence.persistence
              && mode.scopeKinds.includes(consequence.scope.kind),
          ),
    );
}

function isContextUsageCapabilitySupported(
  capabilities: AgentCapabilities,
  event: Extract<AgentEvent, { readonly type: "context.usage.updated" }>,
): boolean {
  const capability = capabilities.context.usage;
  if (
    capability.kind !== "supported"
    || !capability.measurementScopes.includes(
      event.payload.measurementScope,
    )
  ) {
    return false;
  }
  return event.payload.compaction === undefined
    || capabilities.context.compaction.kind === "supported";
}

function isEventCapabilitySupported(
  capabilities: AgentCapabilities,
  event: AgentEvent,
): boolean {
  switch (event.type) {
    case "item.started":
    case "item.updated":
    case "item.completed": {
      if (event.payload.itemKind === "context_compaction") {
        const compaction = capabilities.context.compaction;
        return compaction.kind === "supported"
          && (
            event.payload.details.trigger === "unknown"
            || compaction.triggers.includes(event.payload.details.trigger)
          );
      }
      return isItemKindCapabilitySupported(capabilities, event.payload.itemKind);
    }
    case "content.delta":
      return capabilities.output.streaming
        && isContentStreamCapabilitySupported(
          capabilities,
          event.payload.streamKind,
        );
    case "turn.plan.updated":
    case "turn.plan.proposed":
      return capabilities.output.plans;
    case "turn.diff.updated":
      return capabilities.output.fileChanges !== "none";
    case "artifact.referenced":
      return capabilities.output.artifactKinds.includes(
        event.payload.artifact.kind,
      );
    case "operation.updated":
      return capabilities.operations.kind === "supported";
    case "collaboration.updated":
      return capabilities.collaboration.kind === "supported"
        && capabilities.collaboration.roles.includes(event.payload.node.role);
    case "resource.updated":
      return capabilities.generatedResources.kind === "supported"
        && capabilities.generatedResources.resourceKinds.includes(
          event.payload.resource.kind,
        )
        && (
          event.payload.resource.byteSize === undefined
          || event.payload.resource.byteSize
            <= capabilities.generatedResources.maxBytesPerResource
        );
    case "request.opened":
      if (event.payload.request.requestKind === "approval") {
        return isApprovalRequestCapabilitySupported(capabilities, event);
      }
      return capabilities.requests.elicitation.kind === "supported"
        && event.payload.request.fields.length
          <= capabilities.requests.elicitation.maxFields
        && event.payload.request.fields.every(
          (field) =>
            capabilities.requests.elicitation.kind === "supported"
            && capabilities.requests.elicitation.fieldKinds.includes(field.kind)
            && (
              field.sensitivity === "ordinary"
              || capabilities.requests.elicitation.sensitiveFields
            ),
        );
    case "context.usage.updated":
      return isContextUsageCapabilitySupported(capabilities, event);
    case "usage.observed":
      return isTokenUsageObservationDeclared(capabilities.tokenUsage, event.payload);
    case "turn.started":
    case "request.unavailable":
    case "turn.state_changed":
    case "turn.completed":
    case "progress.updated":
    case "runtime.retrying":
    case "runtime.warning":
    case "runtime.error":
    case "provider.diagnostic":
      return true;
  }
  return unsupportedCapabilitySemantic(event);
}

function assertOutputCapability(
  context: AgentProviderOutputValidationContext,
  output: AgentProviderOutput,
): void {
  if (output.kind === "artifact") {
    if (
      context.capabilities.output.artifactKinds.includes(
        output.candidate.descriptor.kind,
      )
    ) {
      return;
    }
    throwAgentProviderContractError(
      context.providerKey,
      "output_capability_mismatch",
      `Provider ${context.providerKey} emitted an artifact without advertising its kind.`,
    );
  }
  if (
    output.kind === "event"
    && !isEventCapabilitySupported(context.capabilities, output.event)
  ) {
    throwAgentProviderContractError(
      context.providerKey,
      "output_capability_mismatch",
      `Provider ${context.providerKey} emitted ${output.event.type} without advertising support.`,
    );
  }
  if (output.kind === "event" && output.event.type === "operation.updated") {
    if (
      context.operationInvocationId !== undefined
      && output.event.payload.result.invocationId
        !== context.operationInvocationId
    ) {
      throwAgentProviderContractError(
        context.providerKey,
        "output_operation_mismatch",
        `Provider ${context.providerKey} emitted an update for another operation invocation.`,
      );
    }
  }
  if (output.kind === "event" && output.event.type === "collaboration.updated") {
    if (
      context.collaborationId !== undefined
      && output.event.payload.node.collaborationId !== context.collaborationId
    ) {
      throwAgentProviderContractError(
        context.providerKey,
        "output_collaboration_mismatch",
        `Provider ${context.providerKey} emitted an update for another collaboration.`,
      );
    }
  }
  if (output.kind === "event" && output.event.type === "resource.updated") {
    if (
      context.generatedResourceId !== undefined
      && output.event.payload.resource.resourceId
        !== context.generatedResourceId
    ) {
      throwAgentProviderContractError(
        context.providerKey,
        "output_resource_mismatch",
        `Provider ${context.providerKey} emitted an update for another generated resource.`,
      );
    }
  }
}

// ------------------------------------------------------------------------------------------------
//                Output and Operation Results
// ------------------------------------------------------------------------------------------------

/** Usage parse failures keep their contract classification instead of a generic output error. */
function validateProviderOutputShape(
  candidate: AgentProviderOutput,
  providerKey: AgentProviderKey,
): AgentProviderOutput {
  try {
    return validateAgentProviderOutput(candidate);
  } catch (error) {
    const unchecked: unknown = candidate;
    const event = unchecked !== null && typeof unchecked === "object" && "kind" in unchecked
      && unchecked.kind === "event" && "event" in unchecked ? unchecked.event : undefined;
    if (event === null || typeof event !== "object" || !("type" in event) || event.type !== "usage.observed") throw error;
    const parsed = safeParseAgentUsageObservedEvent(event);
    if (parsed.success) throw error;
    return throwAgentProviderContractError(
      providerKey,
      classifyTokenUsageEventIssues(parsed.issues),
      `Provider ${providerKey} emitted a token usage observation outside the Agent14 contract.`,
    );
  }
}

export function validateAgentProviderOutputForContext(
  candidate: AgentProviderOutput,
  context: AgentProviderOutputValidationContext,
): AgentProviderOutput {
  const output = validateProviderOutputShape(candidate, context.providerKey);
  if (output.kind === "event" && context.sessionId !== undefined) {
    if (output.event.sessionId !== context.sessionId) {
      throwAgentProviderContractError(
        context.providerKey,
        "output_session_mismatch",
        `Provider ${context.providerKey} emitted an event for another session.`,
      );
    }
    if (
      context.turnId !== undefined &&
      output.event.turnId !== undefined &&
      output.event.turnId !== context.turnId
    ) {
      throwAgentProviderContractError(
        context.providerKey,
        "output_turn_mismatch",
        `Provider ${context.providerKey} emitted an event for another turn.`,
      );
    }
  }
  if (
    output.kind === "authentication" &&
    output.progress.attemptId !== context.authenticationAttemptId
  ) {
    throwAgentProviderContractError(
      context.providerKey,
      "output_authentication_attempt_mismatch",
      `Provider ${context.providerKey} emitted authentication progress for another attempt.`,
    );
  }
  if (
    output.kind === "authentication"
    && output.progress.interaction !== undefined
    && context.authenticationFlow !== undefined
    && !isAgentAuthenticationInteractionForFlow(context.authenticationFlow, output.progress.interaction)
  ) {
    throwAgentProviderContractError(
      context.providerKey,
      "output_capability_mismatch",
      `Provider ${context.providerKey} emitted a ${output.progress.interaction.kind} interaction for a ${context.authenticationFlow} login.`,
    );
  }
  assertOutputCapability(context, output);
  if (output.kind === "event" && output.event.type === "turn.completed") {
    let structuredOutput = validateAgentStructuredOutputResult({
      providerKey: context.providerKey,
      ...(context.structuredOutputBinding === undefined
        ? {}
        : { binding: context.structuredOutputBinding }),
      result: output.event.payload.structuredOutput,
    });
    if (output.event.payload.outcome !== "completed") return output;
    let event = {
      ...output.event,
      payload: { ...output.event.payload, structuredOutput },
    };
    if (
      structuredOutput.kind === "unavailable"
      && structuredOutput.reason === "schema_mismatch"
      && structuredOutput.issues !== undefined
      && agentProtocolSerializedJsonBytes(event) > AGENT_PROTOCOL_EVENT_BYTES_LIMIT
    ) {
      structuredOutput = Object.freeze({ kind: "unavailable", reason: "schema_mismatch" });
      event = { ...event, payload: { ...event.payload, structuredOutput } };
    }
    parseAgentEvent(event);
    return Object.freeze({
      ...output,
      event: Object.freeze({
        ...event,
        payload: Object.freeze(event.payload),
      }),
    });
  }
  return output;
}

export function validateAgentProviderOperationResult(
  candidate: AgentProviderOperationResult,
  context: AgentProviderOutputValidationContext,
): AgentProviderOperationResult {
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    ![
      "accepted",
      "completed",
      "failed",
      "canceled",
      "waiting_for_request",
    ].includes(candidate.status) ||
    (candidate.outputs !== undefined && !Array.isArray(candidate.outputs))
  ) {
    throwAgentProviderContractError(
      context.providerKey,
      "invalid_operation_result",
      `Provider ${context.providerKey} returned an invalid operation result.`,
    );
  }
  if ((candidate.status === "failed") !== (candidate.error !== undefined)) {
    throwAgentProviderContractError(
      context.providerKey,
      "invalid_operation_result",
      "Only failed provider operation results must include an error.",
    );
  }
  const outputs = candidate.outputs?.map((output) =>
    validateAgentProviderOutputForContext(output, context),
  );
  if (outputs?.some((output) => output.kind === "event" && output.event.type === "usage.observed")) {
    throwAgentProviderContractError(
      context.providerKey,
      "invalid_operation_result",
      "Operation results have no observation turn; token usage waits for the next owned output path.",
    );
  }
  return Object.freeze({
    status: candidate.status,
    ...(outputs === undefined ? {} : { outputs: Object.freeze(outputs) }),
    ...(candidate.error === undefined
      ? {}
      : { error: parseAgentError(candidate.error) }),
  });
}
