// ------------------------------------------------------------------------------------------------
//                resolution.ts - The application's answer to a Codex request, written only while Codex holds it - Dependencies: requests
// ------------------------------------------------------------------------------------------------

import { parseAgentRequestResolution } from '@agen-ai/agent-protocol';

import { callCodexApplication } from '../applicationCallbacks.js';
import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import { createCodexCallWaiters } from '../client/joinedCall.js';
import type { ProviderResolveRequestContext } from '@agen-ai/provider-kit';
import { codexRefusesRequest, codexRejectedAnswer } from '../resolutionCodec.js';
import type { CodexNativeSessionResources, CodexNativeTurnState, CodexTurnRequests } from './contracts.js';

// A pre-write refusal leaves the request answerable. The validated runtime retires sessions
// on thrown delivery failures, which would also prevent a native decline or host cancellation.
const VERIFICATION_REFUSED: AgentRequestResolutionResult = {
  status: 'rejected',
  requestState: 'pending',
  error: {
    code: 'codex_verification_refused', message: 'Current Codex verification does not authorize this answer.',
    category: 'permission', recovery: { kind: 'none' },
  },
};

const UNAVAILABLE: AgentRequestResolutionResult = {
  status: 'rejected',
  requestState: 'unavailable',
  error: {
    code: 'codex_request_unavailable', message: 'Codex no longer holds this request open.',
    category: 'invalid_request', recovery: { kind: 'none' },
  },
};

export function createCodexRequestResolution(options: Readonly<{
  materialization: CodexNativeSessionResources;
  control: CodexNativeTurnState;
  requests: Pick<CodexTurnRequests, 'findPendingRequest' | 'deliverResponse'>;
}>) {
  const { materialization, control, requests } = options;
  return async (input: ProviderResolveRequestContext): Promise<AgentRequestResolutionResult> => {
    if (materialization.threadId !== input.providerConversationId) {
      throw new Error('Codex provider session binding changed before request resolution.');
    }
    input.signal?.throwIfAborted();
    const verification = materialization.observations.verification;
    const resolution = verification ? parseAgentRequestResolution(input.resolution) : input.resolution;
    const pending = requests.findPendingRequest(resolution.requestId);
    if (!pending) return UNAVAILABLE;
    if (control.activeInteractionMode === null) throw new Error('codex_request_interaction_mode_missing');
    // A decline or cancellation resolves an already-owned native request even after authority changes.
    // Keep the original pending request lookup and native offered-decision validation for every reply.
    const authorized = () => {
      if (!verification || codexRefusesRequest(pending, resolution)) return true;
      try {
        materialization.environment.assertCurrent(input.signal);
        verification.assertCurrent();
        return true;
      } catch {
        input.signal?.throwIfAborted();
        return false;
      }
    };
    // A completed write while the request is still open is its delivery; nothing later is awaited.
    let delivery: Awaited<ReturnType<typeof requests.deliverResponse>>;
    try {
      if (!authorized()) return VERIFICATION_REFUSED;
      callCodexApplication(() => input.onProviderExecutionStarted?.());
      if (!authorized()) return VERIFICATION_REFUSED;
      input.signal?.throwIfAborted();
      const waiters = createCodexCallWaiters('reply');
      const signal = input.callerSignal === undefined ? input.signal : input.callerSignal ?? undefined;
      delivery = await waiters.wait(requests.deliverResponse(pending, resolution, waiters), signal, 'failed');
    } catch (error) {
      const rejected = codexRejectedAnswer(error);
      if (rejected) return rejected;
      throw error;
    }
    if (delivery === 'delivered') return { status: 'delivered' };
    if (delivery === 'unavailable') return UNAVAILABLE;
    if (delivery === 'closed') throw new Error('Codex provider session is closed.');
    return { status: 'delivery_uncertain', error: {
      code: 'codex_request_delivery_uncertain',
      message: delivery === 'retired'
        ? 'Codex resolved or withdrew the request before the reply was written.'
        : 'The native request write did not establish delivery.',
      category: 'unknown', recovery: { kind: 'unknown' },
    } };
  };
}
