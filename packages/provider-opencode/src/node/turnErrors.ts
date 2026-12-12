// ------------------------------------------------------------------------------------------------
//                turnErrors.ts - Stable OpenCode turn failure normalization
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';

import { BoundedAsyncQueueError } from '@agen-ai/provider-kit';

export class OpenCodeTurnError extends Error {
  constructor(readonly reasonCode: string) {
    super('The OpenCode turn could not be executed safely.');
    this.name = 'OpenCodeTurnError';
  }
}

export function openCodeTurnReasonCode(error: unknown): string {
  if (error instanceof BoundedAsyncQueueError) {
    if (error.kind === 'overflow') return 'opencode_turn_queue_oversized';
    if (error.kind === 'aborted') return 'opencode_turn_canceled';
    if ((error.kind === 'failed' || error.kind === 'invalid_item') && error.cause) return openCodeTurnReasonCode(error.cause);
    return 'opencode_turn_queue_closed';
  }
  if (error && typeof error === 'object') {
    const reason = (error as { reasonCode?: unknown }).reasonCode;
    if (typeof reason === 'string' && /^[a-z0-9_]{1,120}$/u.test(reason)) return reason;
  }
  return 'opencode_turn_execution_failed';
}

/** A fixed message with OpenCode's stable reason code; OpenCode's own error text stays in its log. */
export function openCodeTurnFailure(reasonCode: string): AgentError {
  if (reasonCode === 'opencode_execution_failed') {
    return Object.freeze({
      category: 'provider',
      code: reasonCode,
      message: 'OpenCode could not complete the turn. Its own log has the details.',
      recovery: Object.freeze({ kind: 'none' }),
      context: Object.freeze({ component: 'provider-opencode', operation: 'opencode.turn' }),
    });
  }
  return Object.freeze({
    category: 'unknown',
    code: reasonCode,
    message: 'The OpenCode turn could not be completed safely.',
    recovery: Object.freeze({ kind: 'unknown' }),
    context: Object.freeze({ component: 'provider-opencode', operation: 'opencode.turn' }),
  });
}
