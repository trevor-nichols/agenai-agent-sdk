// ------------------------------------------------------------------------------------------------
//                mapperRequests.ts - Grok permission prompts as approvals with Grok's own options
// ------------------------------------------------------------------------------------------------

import type { AcpRequestId } from '@agen-ai/acp-transport';
import {
  AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH,
  AGENT_APPROVAL_LABEL_MAX_LENGTH,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  parseAgentApprovalOptionId,
  parseAgentRequestId,
  type AgentApprovalOption,
  type AgentApprovalOptionId,
  type AgentRequest,
  type AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { boundGrokBuildText, displayText } from './displayText.js';
import {
  createGrokBuildRuntimeEvent,
  grokBuildLocalId,
  grokBuildProviderRefs,
} from './mapperEvent.js';
import { grokBuildCredentialText, grokBuildReferenceId } from './credentials.js';
import { containsGrokBuildSensitiveText } from './mapperPayloads.js';
import { mapGrokBuildToolUpdate } from './mapperTools.js';
import type {
  GrokBuildPendingRequest,
  GrokBuildTurnMappingContext,
  GrokBuildTurnMappingState,
} from './mapperTypes.js';
import { GROK_BUILD_NATIVE_REQUEST_METHODS, type GrokBuildNativeRequest } from './nativeRequests.js';
import {
  grokBuildPermissionSelection,
  parseGrokBuildPermissionRequest,
  type GrokBuildPermissionOption,
  type GrokBuildPermissionOptionKind,
} from './permissionBridge.js';

// ------------------------------------------------------------------------------------------------
//                Identity
// ------------------------------------------------------------------------------------------------

export function grokBuildProviderRequestKey(requestId: AcpRequestId): string {
  return grokBuildReferenceId('request', `${typeof requestId === 'number' ? 'number' : 'string'}:${String(requestId)}`);
}

/** Unique in the session: the Grok process, the turn and the callback's arrival, beside Grok's own id. */
export function grokBuildCanonicalRequestId(request: GrokBuildNativeRequest, context: GrokBuildTurnMappingContext) {
  return parseAgentRequestId(grokBuildLocalId('request', [
    context.materializationRevision, context.providerTurnId, request.occurrence, grokBuildProviderRequestKey(request.requestId),
  ].join('\0')));
}

function bounded(value: string, maximum: number): string {
  return boundGrokBuildText(value.trim(), maximum).trimEnd();
}

// ------------------------------------------------------------------------------------------------
//                Opening
// ------------------------------------------------------------------------------------------------

export interface GrokBuildOpenedRequest {
  readonly pending: GrokBuildPendingRequest;
  readonly outputs: readonly AgentProviderOutput[];
}

/** Shown when Grok's own option name cannot be shown without a secret or a credential URL. */
const OPTION_KIND_LABELS = Object.freeze({
  allow_once: 'Allow once',
  allow_always: 'Always allow',
  reject_once: 'Reject once',
  reject_always: 'Always reject',
} as const satisfies Record<GrokBuildPermissionOptionKind, string>);

function publishableOptionId(nativeId: string): AgentApprovalOptionId | undefined {
  if (grokBuildCredentialText(nativeId) !== nativeId || containsGrokBuildSensitiveText(nativeId)) return undefined;
  try {
    return parseAgentApprovalOptionId(nativeId);
  } catch {
    return undefined;
  }
}

/**
 * Grok's own option ids, except one the member may not see or the protocol refuses: that one is offered as
 * `option-N`, from its position on, numbered past every id kept and every other alias. Each offered id maps
 * back to exactly its Grok id.
 */
function canonicalOptionIds(options: readonly GrokBuildPermissionOption[]): ReadonlyMap<AgentApprovalOptionId, string> {
  const kept = options.map((option) => publishableOptionId(option.optionId));
  const taken = new Set<string>(kept.filter((optionId) => optionId !== undefined));
  const offered = kept.map((optionId, index) => {
    if (optionId !== undefined) return optionId;
    let position = index + 1;
    while (taken.has(`option-${position}`)) position += 1;
    taken.add(`option-${position}`);
    return parseAgentApprovalOptionId(`option-${position}`);
  });
  const nativeIds = new Map(offered.map((optionId, index) => [optionId, options[index]!.optionId]));
  if (offered.some((optionId, index) => nativeIds.get(optionId) !== options[index]!.optionId)) {
    throw new Error('grok_build_permission_option_ambiguous');
  }
  return nativeIds;
}

/** Grok remembers `allow_always` and `reject_always` answers itself (provider-managed remembrance). */
function canonicalOption(option: GrokBuildPermissionOption, optionId: AgentApprovalOptionId): AgentApprovalOption {
  const kind = Object.hasOwn(OPTION_KIND_LABELS, option.kind) ? option.kind as GrokBuildPermissionOptionKind : undefined;
  const name = displayText(option.name, 'label') || (kind ? OPTION_KIND_LABELS[kind] : 'Native Grok option');
  const description = displayText(option.description, 'permission.description');
  const remembered = option.kind === 'allow_always' || option.kind === 'reject_always';
  return {
    optionId,
    label: name,
    ...(description === undefined ? {} : { description }),
    // A new native option may authorize an action. Mark it as requiring approval rather than implying denial is safe.
    decision: kind === undefined || kind.startsWith('allow') ? 'approved' : 'denied',
    consequence: remembered || kind === undefined
      ? {
          kind: 'provider_managed_remembrance',
          duration: { kind: 'unknown' },
          applicability: { kind: 'unknown' },
          explanation: kind === undefined ? 'Grok has not described this option’s effect or persistence. Its native choice is sent unchanged.'
            : bounded(`Grok remembers this answer itself: ${name}`, AGENT_APPROVAL_DESCRIPTION_MAX_LENGTH),
        }
      : { kind: 'scoped', persistence: 'once', scope: { kind: 'exact_action' } },
  };
}

/** Opens one permission prompt; a subagent's tool, absent from this turn, becomes this turn's item. */
export function openGrokBuildPermission(input: {
  readonly request: GrokBuildNativeRequest;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
}): GrokBuildOpenedRequest {
  const permission = parseGrokBuildPermissionRequest(input.request);
  const toolCallId = permission.toolCall.toolCallId;
  const subagent = permission.requestingSessionId !== input.context.providerThreadId;
  const knownChild = subagent && input.state.observations?.collaboration.isSessionInTree(permission.requestingSessionId);
  const prompt = `${knownChild ? 'A Grok subagent asks' : 'Grok asks'} for permission`;
  const nativeTitle = displayText(permission.toolCall.title, 'permission.detail');
  const detail = bounded(nativeTitle ?? '', AGENT_PROTOCOL_TEXT_MAX_LENGTH - prompt.length - 2);
  const canonicalRequestId = grokBuildCanonicalRequestId(input.request, input.context);
  const existingTool = subagent ? undefined : input.state.tools.get(toolCallId);
  const syntheticToolKey = existingTool?.status === 'pending' || existingTool?.status === 'in_progress'
    ? undefined : grokBuildLocalId('approval-subject', canonicalRequestId);
  const outputs: AgentProviderOutput[] = [];
  if (syntheticToolKey !== undefined) {
    outputs.push(...mapGrokBuildToolUpdate({
      update: {
        ...input.request.params.toolCall as Readonly<Record<string, unknown>>,
        toolCallId,
        sessionUpdate: 'tool_call',
      },
      context: { ...input.context, providerThreadId: permission.requestingSessionId },
      state: input.state,
      occurredAt: input.occurredAt,
      method: 'session/request_permission',
      syntheticToolKey,
      publishedTitle: { text: nativeTitle ?? (permission.toolCall.title === undefined ? undefined : '[REDACTED]') },
    }).events);
  }
  const tool = input.state.tools.get(syntheticToolKey ?? toolCallId)!;
  const providerRequestKey = grokBuildProviderRequestKey(input.request.requestId);
  const nativeIds = canonicalOptionIds(permission.options);
  const options = [...nativeIds.keys()].map((optionId, index) => canonicalOption(permission.options[index]!, optionId));
  const pending: GrokBuildPendingRequest = {
    kind: 'permission',
    providerRequestKey,
    canonicalRequestId,
    native: input.request,
    subjectItemId: tool.snapshot.itemId,
    ...(syntheticToolKey === undefined ? {} : { syntheticToolKey }),
    answer(resolution: AgentRequestResolution) {
      if (resolution.requestKind !== 'approval') throw new Error('grok_build_permission_resolution_invalid');
      if (resolution.disposition === 'canceled') return null;
      const nativeId = nativeIds.get(resolution.optionId);
      if (nativeId === undefined) throw new Error('grok_build_permission_option_unoffered');
      return grokBuildPermissionSelection(nativeId);
    },
    status: 'pending',
    resolutionEmitted: false,
  };
  input.state.requests.set(canonicalRequestId, pending);
  const subject = tool.snapshot.itemKind === 'command_execution' ? 'command'
    : tool.snapshot.itemKind === 'file_change' ? 'file_change' : 'tool';
  const request: AgentRequest = {
    requestKind: 'approval',
    requestId: canonicalRequestId,
    prompt: `${prompt}${detail ? `: ${detail}` : '.'}`,
    subject: { kind: subject, title: bounded(tool.snapshot.title ?? '', AGENT_APPROVAL_LABEL_MAX_LENGTH) || 'Grok tool', itemId: tool.snapshot.itemId },
    options,
  };
  return { pending, outputs: [...outputs, ...openedEvents(input, pending, request, 'Grok is waiting for permission.', toolCallId)] };
}

export function openedEvents(
  input: { readonly context: GrokBuildTurnMappingContext; readonly occurredAt: string },
  pending: GrokBuildPendingRequest,
  request: AgentRequest,
  message: string,
  itemId?: string,
) {
  const referenceContext = { ...input.context, providerThreadId: pending.native.requestingSessionId };
  const providerRefs = grokBuildProviderRefs(referenceContext, itemId, pending.providerRequestKey);
  const source = { method: GROK_BUILD_NATIVE_REQUEST_METHODS[pending.kind], payload: { requestId: pending.providerRequestKey } };
  return [
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'request.opened', providerRefs, payload: { request },
    }, { version: 2, kind: pending.kind, providerRequestKey: pending.providerRequestKey }),
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'turn.state_changed', providerRefs,
      payload: { state: 'waiting_for_request', requestId: pending.canonicalRequestId, message },
    }),
  ];
}

// ------------------------------------------------------------------------------------------------
//                Resolution
// ------------------------------------------------------------------------------------------------

export function resumedGrokBuildTurnEvents(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly occurredAt: string;
}) {
  return [
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'turn.state_changed',
      providerRefs: grokBuildProviderRefs(input.context),
      payload: { state: 'running', message: 'Grok Build resumed the existing turn.' },
    }),
  ];
}

/** A request Grok or the turn withdrew closes for the member; Grok already has its native cancel. */
export function withdrawnGrokBuildRequestEvents(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly occurredAt: string;
  readonly pending: GrokBuildPendingRequest;
}) {
  input.pending.status = 'withdrawn';
  input.pending.resolutionEmitted = true;
  return [
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'request.unavailable',
      providerRefs: grokBuildProviderRefs({ ...input.context, providerThreadId: input.pending.native.requestingSessionId },
        undefined, input.pending.providerRequestKey),
      payload: { requestId: input.pending.canonicalRequestId, reason: 'withdrawn' },
    }),
  ];
}
