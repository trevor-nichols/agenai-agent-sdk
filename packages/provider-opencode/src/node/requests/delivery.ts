// ------------------------------------------------------------------------------------------------
//                delivery.ts - What OpenCode's answer to a reply proves (D49) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import type { OpenCodeEvent } from '../events/stream.js';
import { OpenCodeTransportError } from '../transport/client.js';
import { openCodeCallerWait, type OpenCodeCallerLeave } from '../joinedCalls.js';
import type { OpenCodeRequestReply } from './types.js';

/**
 * `delivered`: OpenCode answered 2xx while it still held the request. `uncertain`: no definitive answer, or OpenCode
 * retired the request or ended its session first. `refused`: OpenCode's 4xx, or the request was already retired when
 * the reply would have been written; nothing was applied.
 */
export type OpenCodeReplyReceipt =
  | Readonly<{ kind: 'delivered' }>
  | Readonly<{ kind: 'refused'; requestState: 'pending' | 'unavailable'; reasonCode: string }>
  | Readonly<{ kind: 'uncertain'; reasonCode: string }>;

/** The event OpenCode sends when it applies exactly this reply; any other settling event retires the request. */
export function openCodeReplyEcho(reply: OpenCodeRequestReply): (event: OpenCodeEvent) => boolean {
  if (reply.kind === 'permission') return (event) => event.type === 'permission.replied' && event.data.reply === reply.decision;
  if (reply.kind === 'form_reply') return (event) => event.type === 'form.replied' && isDeepStrictEqual(event.data.answer, reply.answer);
  return (event) => event.type === 'form.cancelled';
}

/** A reply call that threw: undefined when OpenCode still answered 2xx (an unreadable body). */
export function openCodeReplyFailure(error: unknown, held: boolean): OpenCodeReplyReceipt | undefined {
  const status = error instanceof OpenCodeTransportError ? error.diagnostics.status : undefined;
  if (status !== undefined && status >= 200 && status < 300) return undefined;
  const reasonCode = error instanceof OpenCodeTransportError ? error.reasonCode : 'opencode_request_reply_failed';
  // No direct answer (a dropped call, a timeout or 408, a redirect, a 5xx), or OpenCode no longer holds the request (404, 409).
  if (status === undefined || status < 400 || status >= 500 || status === 404 || status === 408 || status === 409) return { kind: 'uncertain', reasonCode };
  return { kind: 'refused', requestState: held ? 'pending' : 'unavailable', reasonCode };
}

/** The application's answer can remain in flight after its caller stops waiting. */
export function openCodeReceiptWithin(delivery: Promise<OpenCodeReplyReceipt>, signal: AbortSignal | undefined,
  leave: OpenCodeCallerLeave): Promise<OpenCodeReplyReceipt> {
  return openCodeCallerWait(delivery, signal, () => ({ kind: 'uncertain', reasonCode: 'opencode_request_answer_unconfirmed' }), leave);
}

export function openCodeResolutionResult(receipt: OpenCodeReplyReceipt): AgentRequestResolutionResult {
  if (receipt.kind === 'delivered') return { status: 'delivered' };
  if (receipt.kind === 'uncertain') {
    return { status: 'delivery_uncertain', error: { code: receipt.reasonCode,
      message: 'OpenCode did not confirm the answer while it held the request.', category: 'unknown', recovery: { kind: 'unknown' } } };
  }
  return { status: 'rejected', requestState: receipt.requestState, error: { code: receipt.reasonCode,
    message: 'OpenCode refused the answer.', category: 'unknown', recovery: { kind: 'unknown' } } };
}
