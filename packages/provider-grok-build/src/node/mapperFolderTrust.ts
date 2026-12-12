// ------------------------------------------------------------------------------------------------
//                mapperFolderTrust.ts - Grok's own grant or decline for a workspace trust request
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentApprovalOptionId, type AgentRequest } from '@agen-ai/agent-protocol';
import { boundGrokBuildText, displayText } from './displayText.js';
import { grokBuildLocalId } from './mapperEvent.js';
import { grokBuildCanonicalRequestId, grokBuildProviderRequestKey, openedEvents, type GrokBuildOpenedRequest } from './mapperRequests.js';
import { mapGrokBuildToolUpdate } from './mapperTools.js';
import type { GrokBuildPendingRequest, GrokBuildTurnMappingContext, GrokBuildTurnMappingState } from './mapperTypes.js';
import type { GrokBuildNativeRequest } from './nativeRequests.js';

export const GROK_BUILD_TRUST_TITLE = 'Allow workspace configuration?';
export const GROK_BUILD_TRUST_GRANT = 'Allow workspace configuration';
export const GROK_BUILD_TRUST_DECLINE = 'Keep configuration gated';
export const GROK_BUILD_TRUST_SCOPE = 'Grok manages persistent trust for this workspace, including future configuration. It can affect other Grok sessions using the same profile.';

export function openGrokBuildFolderTrust(input: {
  readonly request: GrokBuildNativeRequest;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
}): GrokBuildOpenedRequest {
  const canonicalRequestId = grokBuildCanonicalRequestId(input.request, input.context);
  const syntheticToolKey = grokBuildLocalId('folder-trust', canonicalRequestId);
  const subject = mapGrokBuildToolUpdate({
    ...input, context: { ...input.context, providerThreadId: input.request.requestingSessionId },
    update: { sessionUpdate: 'tool_call', toolCallId: grokBuildProviderRequestKey(input.request.requestId), kind: 'other' },
    method: '_x.ai/folder_trust/request', syntheticToolKey, publishedTitle: { text: GROK_BUILD_TRUST_TITLE },
  });
  const workspace = displayText(input.request.params.workspace, 'permission.detail');
  const kinds = (Array.isArray(input.request.params.configKinds) ? input.request.params.configKinds : [])
    .map((kind) => displayText(kind, 'permission.detail')).filter(Boolean);
  const subjectItemId = input.state.tools.get(syntheticToolKey)!.snapshot.itemId;
  const pending: GrokBuildPendingRequest = {
    kind: 'trust', canonicalRequestId, providerRequestKey: grokBuildProviderRequestKey(input.request.requestId),
    native: input.request, subjectItemId, syntheticToolKey, status: 'pending', resolutionEmitted: false,
    answer(resolution) {
      if (resolution.requestKind !== 'approval') throw new Error('grok_build_trust_resolution_invalid');
      if (resolution.disposition === 'canceled') return null;
      if (resolution.optionId !== 'trust' && resolution.optionId !== 'reject') throw new Error('grok_build_trust_option_invalid');
      return { outcome: resolution.optionId };
    },
  };
  input.state.requests.set(canonicalRequestId, pending);
  const request: AgentRequest = {
    requestKind: 'approval', requestId: canonicalRequestId,
    prompt: boundGrokBuildText([
      GROK_BUILD_TRUST_TITLE, ...(workspace ? [`Workspace: ${workspace}`] : []),
      ...(kinds.length > 0 ? [`Detected configuration: ${kinds.join(', ')}`] : []),
    ].join('\n'), AGENT_PROTOCOL_TEXT_MAX_LENGTH),
    subject: { kind: 'other', title: GROK_BUILD_TRUST_TITLE, itemId: subjectItemId },
    options: [
      { optionId: parseAgentApprovalOptionId('trust'), label: GROK_BUILD_TRUST_GRANT, decision: 'approved',
        consequence: { kind: 'provider_managed_remembrance', duration: { kind: 'unknown' },
          applicability: { kind: 'unknown' }, explanation: GROK_BUILD_TRUST_SCOPE } },
      { optionId: parseAgentApprovalOptionId('reject'), label: GROK_BUILD_TRUST_DECLINE, decision: 'denied',
        consequence: { kind: 'scoped', persistence: 'once', scope: { kind: 'exact_action' } } },
    ],
  };
  return { pending, outputs: [...subject.events, ...openedEvents(input, pending, request, 'Grok is waiting for a workspace trust decision.')] };
}
