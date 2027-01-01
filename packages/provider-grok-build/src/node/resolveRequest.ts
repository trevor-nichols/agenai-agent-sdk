// ------------------------------------------------------------------------------------------------
//                resolveRequest.ts - Native turn request delivery and confirmation
// ------------------------------------------------------------------------------------------------

import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';
import type { ProviderResolveRequestContext } from '@agen-ai/provider-kit';
import { resumedGrokBuildTurnEvents } from './mapperRequests.js';
import { parseGrokBuildRequestResolution } from './requestContinuation.js';
import { assertGrokBuildRetainedTurnContext } from './turnContext.js';
import { GrokBuildTurnExecutionError } from './turnErrors.js';
import type { RunGrokBuildTurnDependencies } from './turnInitialization.js';

export async function resolveGrokBuildTurnRequest(
  command: ProviderResolveRequestContext,
  dependencies: Pick<RunGrokBuildTurnDependencies, 'state' | 'now'>,
): Promise<AgentRequestResolutionResult> {
  command.signal?.throwIfAborted();
  const retained = dependencies.state.retainedTurn;
  if (!retained || !['waiting_for_request', 'terminal'].includes(retained.status) || retained.cancellationAttempt) {
    throw new GrokBuildTurnExecutionError('grok_build_request_context_missing');
  }
  assertGrokBuildRetainedTurnContext({ retained, sessionId: command.sessionId, turnId: retained.mappingContext.turnId });
  const parsed = parseGrokBuildRequestResolution({ resolution: command.resolution, state: retained.mappingState });
  const unavailableReceipt = { status: 'rejected', requestState: 'unavailable', error: {
    code: 'grok_build_request_callback_unavailable', message: 'Grok withdrew the request or the turn ended before the answer.',
    category: 'unknown', recovery: { kind: 'unknown' },
  } } as const satisfies AgentRequestResolutionResult;
  if (retained.status === 'terminal' || parsed.pending.status !== 'pending') return unavailableReceipt;
  const request = parsed.pending.native;
  if (!request.enterAnswer(parsed.result, command.signal)) return unavailableReceipt;
  parsed.pending.status = parsed.result === null ? 'canceled' : 'resolved';
  const resume = () => {
    if (retained.status !== 'waiting_for_request' || dependencies.state.retainedTurn !== retained) return;
    parsed.pending.resolutionEmitted = true;
    try {
      retained.runtimeAccess.resume();
      retained.status = 'active';
      retained.queue.push({
        kind: 'request_resolved',
        pending: parsed.pending,
        outputs: resumedGrokBuildTurnEvents({ context: retained.mappingContext, occurredAt: dependencies.now().toISOString() }),
      });
    } catch (error) {
      retained.queue.push({ kind: 'session_failed', error: error instanceof Error ? error : new GrokBuildTurnExecutionError('grok_build_resume_failed') });
    }
  };
  if (await request.delivery) {
    resume();
    return { status: 'delivered' };
  }
  if (request.refused?.()) return unavailableReceipt;
  // ACP retains the entered write even when native retirement has already made delivery uncertain.
  void request.written.then(resume).catch(() => undefined);
  return { status: 'delivery_uncertain', error: {
    code: 'grok_build_request_delivery_unconfirmed',
    message: 'The reply write did not complete while the Grok request was pending.',
    category: 'provider',
    recovery: { kind: 'none' },
  } };
}
