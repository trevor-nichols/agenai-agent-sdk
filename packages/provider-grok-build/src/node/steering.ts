// ------------------------------------------------------------------------------------------------
//                steering.ts - Submit additional input to the running native Grok turn
// ------------------------------------------------------------------------------------------------

import { AcpRemoteError } from '@agen-ai/acp-transport';
import type { AgentProviderSteerTurnInput, AgentTurnSteeringResult } from '@agen-ai/agent-runtime';
import { GROK_BUILD_REQUEST_TIMEOUT_MS } from './constants.js';
import { recordGrokBuildValue } from './nativeShape.js';
import type { GrokBuildRetainedTurnContext } from './turnContext.js';
import { grokBuildRemoteFailure, grokBuildRemoteRejectedBeforeEffect, grokBuildTurnFailure, grokBuildTurnReasonCode, GrokBuildTurnExecutionError } from './turnErrors.js';
import { mapGrokBuildTurnInput } from './turnInput.js';

export const GROK_BUILD_INTERJECT_METHOD = '_x.ai/interject';

export async function steerGrokBuildTurn(
  turn: GrokBuildRetainedTurnContext | null,
  input: AgentProviderSteerTurnInput,
): Promise<AgentTurnSteeringResult> {
  const active = () => turn?.promptSubmitted && !turn.promptResponseObserved
    && turn.mappingContext.turnId === input.turnId
    && (turn.status === 'active' || turn.status === 'waiting_for_request' || turn.status === 'resuming');
  if (!turn || !active()) return { status: 'rejected', error: grokBuildTurnFailure('grok_build_steer_no_active_turn') };
  const lease = turn.runtimeAccess;
  let entered = false;
  try {
    const mapped = await mapGrokBuildTurnInput(input, lease.environment, lease.attestation);
    await mapped.revalidate();
    const response = recordGrokBuildValue(await lease.client.request(GROK_BUILD_INTERJECT_METHOD, {
      sessionId: lease.providerThreadId, text: mapped.text, content: mapped.prompt.map((block) => ({ ...block })),
    }, {
      signal: input.signal, timeoutMs: GROK_BUILD_REQUEST_TIMEOUT_MS,
      onBeforeWrite() {
        if (!active()) throw new GrokBuildTurnExecutionError('grok_build_steer_no_active_turn');
        entered = true;
      },
    }));
    const wrapped = recordGrokBuildValue(response.result);
    if (wrapped.status === 'queued' || response.status === 'queued') return { status: 'delivered' };
    return { status: 'delivery_uncertain', error: grokBuildTurnFailure('grok_build_steer_receipt_unknown') };
  } catch (error) {
    if (error instanceof AcpRemoteError && grokBuildRemoteRejectedBeforeEffect(error)) {
      return { status: 'rejected', error: grokBuildRemoteFailure(error, 'grok-build.steer') };
    }
    const code = grokBuildTurnReasonCode(error);
    if (entered && code === 'acp_request_deadline_exceeded') void lease.reportFailure('grok_build_steer_timeout');
    return { status: entered ? 'delivery_uncertain' : 'rejected', error: grokBuildTurnFailure(code) };
  }
}
