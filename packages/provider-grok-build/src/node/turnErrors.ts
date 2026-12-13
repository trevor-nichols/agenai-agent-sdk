// ------------------------------------------------------------------------------------------------
//                turnErrors.ts - Stable Grok Build turn failure normalization
// ------------------------------------------------------------------------------------------------

import type { GrokBuildTurnMappingContext } from './mapperTypes.js';
import type { AgentError } from '@agen-ai/agent-protocol';
import type { AcpRemoteError } from '@agen-ai/acp-transport';
import { BoundedAsyncQueueError } from '@agen-ai/provider-kit';
import { displayText } from './displayText.js';

// ------------------------------------------------------------------------------------------------
//                Stable Errors
// ------------------------------------------------------------------------------------------------

export class GrokBuildTurnExecutionError extends Error {
  constructor(readonly reasonCode: string) {
    super('The Grok Build turn could not be executed safely.');
    this.name = 'GrokBuildTurnExecutionError';
  }
}

export class GrokBuildInitialTurnError extends Error {
  readonly reasonCode: string;

  constructor(
    readonly context: GrokBuildTurnMappingContext,
    cause: unknown,
  ) {
    super('The Grok Build turn failed before its provider prompt was submitted.');
    this.name = 'GrokBuildInitialTurnError';
    this.reasonCode = grokBuildTurnReasonCode(cause);
  }
}

export function grokBuildTurnReasonCode(error: unknown): string {
  if (error instanceof BoundedAsyncQueueError) {
    switch (error.kind) {
      case 'invalid_limit':
        return 'grok_build_turn_queue_limit_invalid';
      case 'overflow':
        return 'grok_build_turn_queue_oversized';
      case 'closed':
        return 'grok_build_turn_queue_closed';
      case 'aborted':
        return 'grok_build_turn_queue_canceled';
      case 'failed':
      case 'invalid_item':
        return grokBuildTurnReasonCode(error.cause);
    }
  }
  if (error && typeof error === 'object') {
    const reason = (error as { reasonCode?: unknown }).reasonCode;
    if (typeof reason === 'string' && /^[a-z0-9_]{1,120}$/u.test(reason)) return reason;
  }
  return 'grok_build_turn_execution_failed';
}

export function grokBuildTurnFailure(reasonCode: string): AgentError {
  return Object.freeze({
    category: 'unknown',
    code: reasonCode,
    message: 'The Grok Build turn could not be completed safely.',
    recovery: Object.freeze({ kind: 'unknown' }),
    context: Object.freeze({ component: 'provider-grok-build', operation: 'grok-build.turn' }),
  });
}

export function grokBuildRemoteFailure(error: AcpRemoteError, operation = 'grok-build.turn'): AgentError {
  const generic = grokBuildTurnFailure(error.reasonCode);
  const message = displayText(error.remoteMessage, 'prompt.error') ?? generic.message;
  const fallback = { ...generic, message, context: { component: 'provider-grok-build', operation } };
  switch (error.code) {
    case -32000:
      return Object.freeze({
        ...fallback, category: 'authentication', code: 'provider_authentication_required',
        recovery: Object.freeze({ kind: 'user_action', action: 'authenticate' }),
      });
    case -32602:
      return Object.freeze({
        ...fallback, category: 'invalid_request', code: 'provider_invalid_request',
      });
    case -32002:
      return Object.freeze({ ...fallback, category: 'invalid_request', code: 'provider_resource_not_found' });
    case -32700:
    case -32600:
    case -32601:
      return Object.freeze({
        ...fallback, category: 'protocol', code: 'provider_protocol_error',
      });
    case -32603:
      return Object.freeze({
        ...fallback, category: 'provider', code: 'provider_failed',
      });
    // Grok's own code for a reached usage limit.
    case -32003:
      return Object.freeze({
        ...fallback, category: 'rate_limited', code: 'grok_build_usage_limit_reached',
        recovery: Object.freeze({ kind: 'retry' }),
      });
    default:
      return fallback;
  }
}

/** ACP rejections that precede the requested effect. An internal error can follow a partial mutation. */
export function grokBuildRemoteRejectedBeforeEffect(error: AcpRemoteError): boolean {
  return [-32700, -32600, -32601, -32602, -32000, -32002].includes(error.code);
}
