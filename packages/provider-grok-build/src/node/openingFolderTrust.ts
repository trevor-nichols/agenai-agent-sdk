// ------------------------------------------------------------------------------------------------
//                openingFolderTrust.ts - Present native folder trust during runtime session opening
// ------------------------------------------------------------------------------------------------

import { AGENT_SESSION_DECISION_DESCRIPTION_MAX_LENGTH, parseAgentSessionDecisionRequest, parseAgentSessionDecisionResponseFor } from '@agen-ai/agent-protocol';
import type { AgentProviderSessionContext, AgentRequestResolutionResult, AgentSessionInteractionTerminal } from '@agen-ai/agent-runtime';
import { grokBuildReferenceId } from './credentials.js';
import { grokBuildString } from './mapperPayloads.js';
import { boundGrokBuildText, displayText } from './displayText.js';
import { GROK_BUILD_TRUST_DECLINE, GROK_BUILD_TRUST_GRANT, GROK_BUILD_TRUST_SCOPE, GROK_BUILD_TRUST_TITLE } from './mapperFolderTrust.js';
import type { GrokBuildNativeRequest } from './nativeRequests.js';
import { grokBuildTurnFailure } from './turnErrors.js';

export function createGrokBuildOpeningTrust(context: AgentProviderSessionContext) {
  const interactions = context.interactions;
  if (!interactions) return undefined;
  return (native: GrokBuildNativeRequest) => {
    const workspace = grokBuildString(native.params.workspace, 'grok_build_trust_workspace_invalid', 4_096);
    const publicWorkspace = grokBuildReferenceId('workspace', workspace);
    const shown = displayText(workspace, 'path');
    const kinds = (Array.isArray(native.params.configKinds) ? native.params.configKinds : [])
      .flatMap((value) => displayText(value, 'permission.detail') ?? []);
    const description = [
      ...(shown && shown !== workspace ? [`Workspace: ${shown}`] : []),
      ...(kinds.length ? [`Detected configuration: ${kinds.join(', ')}`] : []),
    ].join('\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F-\u009F]/gu, '');
    const request = parseAgentSessionDecisionRequest({
      kind: 'decision', requestId: `grok-trust:${native.occurrence}`, sessionId: context.sessionId,
      title: GROK_BUILD_TRUST_TITLE, target: { kind: 'workspace', path: publicWorkspace === workspace ? workspace : `/${publicWorkspace}` },
      ...(description ? { description: boundGrokBuildText(description, AGENT_SESSION_DECISION_DESCRIPTION_MAX_LENGTH).trimEnd() } : {}),
      choices: [
        { choiceId: 'trust', label: GROK_BUILD_TRUST_GRANT, description: GROK_BUILD_TRUST_SCOPE,
          consequence: { kind: 'grant', scope: 'workspace',
            persistence: { kind: 'provider_managed', duration: 'persistent', mayAffectOtherSessions: true } } },
        { choiceId: 'reject', label: GROK_BUILD_TRUST_DECLINE, description: 'Keep Grok project configuration gated.',
          consequence: { kind: 'decline', configuration: 'remains_gated' } },
      ],
    });
    const terminal = Promise.withResolvers<AgentSessionInteractionTerminal>();
    void native.written.then(async () => {
      if (!await native.delivery) terminal.resolve({ kind: 'withdrawn' });
    });
    void Promise.resolve(interactions.onRequest({
      kind: 'direct', request, signal: native.signal, terminal: terminal.promise,
      async respond({ signal, ...value }): Promise<AgentRequestResolutionResult> {
        signal?.throwIfAborted();
        const response = parseAgentSessionDecisionResponseFor(request, value);
        if (native.signal.aborted || !native.enterAnswer({ outcome: response.choiceId }, signal)) {
          return { status: 'rejected', requestState: 'unavailable', error: grokBuildTurnFailure('grok_build_trust_unavailable') };
        }
        if (await native.delivery) {
          terminal.resolve({ kind: 'answered', response });
          return { status: 'delivered' };
        }
        if (native.refused?.()) {
          terminal.resolve({ kind: 'withdrawn' });
          return { status: 'rejected', requestState: 'unavailable', error: grokBuildTurnFailure('grok_build_trust_unavailable') };
        }
        const error = grokBuildTurnFailure('grok_build_trust_delivery_uncertain');
        terminal.resolve({ kind: 'delivery_uncertain', error });
        return { status: 'delivery_uncertain', error };
      },
    })).catch(() => { native.cancel(); });
  };
}
