// ------------------------------------------------------------------------------------------------
//                reply.ts - A native answer to an OpenCode request, and what OpenCode's response proves - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEventRouter } from '../eventRouter.js';
import type { OpenCodeWriteOwner } from '../joinedCalls.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from '../transport/client.js';
import { openCodeReplyEcho, openCodeReplyFailure, type OpenCodeReplyReceipt } from './delivery.js';
import type { OpenCodeRequestReply } from './types.js';

export type OpenCodeReplyTarget = Readonly<{ kind: 'permission' | 'question'; sessionId: string; nativeId: string }>;

async function sendReply(client: OpenCodeHttpClient, target: OpenCodeReplyTarget, reply: OpenCodeRequestReply,
  owner: OpenCodeWriteOwner): Promise<void> {
  const session = `/api/session/${encodeURIComponent(target.sessionId)}`;
  // The ledger waits for OpenCode's answer whatever its caller does, so no second writer answers the request meanwhile.
  if (reply.kind === 'permission') {
    await client.request({ operation: 'permission.reply', method: 'POST',
      path: `${session}/permission/${encodeURIComponent(target.nativeId)}/reply`, body: { decision: reply.decision }, owner });
  } else if (reply.kind === 'form_reply') {
    await client.request({ operation: 'form.reply', method: 'POST',
      path: `${session}/form/${encodeURIComponent(target.nativeId)}/reply`, body: { answer: reply.answer }, owner });
  } else {
    await client.request({ operation: 'form.cancel', method: 'DELETE', path: `${session}/form/${encodeURIComponent(target.nativeId)}`,
      owner });
  }
}

/**
 * The only way a native reply is written, by the application or by the provider's own refusals: through the router's
 * ledger, so nothing is written once OpenCode retired the request and one writer at a time sends it, while the router
 * watches the request. Every native answer settles the request in the ledger, as does OpenCode's "not found".
 * `admit` is checked as the answer is sent, after any writer before it: an answer its session's close overtook is refused.
 */
export function replyToOpenCode(client: OpenCodeHttpClient, router: OpenCodeEventRouter, target: OpenCodeReplyTarget,
  reply: OpenCodeRequestReply, admit: (() => void) | undefined, owner: OpenCodeWriteOwner): Promise<OpenCodeReplyReceipt> {
  return router.ledger.write(target.nativeId, async () => {
    admit?.();
    const stop = router.watch(target, openCodeReplyEcho(reply));
    let failure: OpenCodeReplyReceipt | undefined;
    try {
      await sendReply(client, target, reply, owner);
    } catch (error) {
      failure = openCodeReplyFailure(error, router.ledger.holds(target.nativeId));
      if (error instanceof OpenCodeTransportError && error.category === 'not_found') router.ledger.settled(target.nativeId);
    }
    const retired = stop();
    if (failure) return failure;
    router.ledger.settled(target.nativeId);
    return retired ? { kind: 'uncertain', reasonCode: 'opencode_request_retired' } : { kind: 'delivered' };
  });
}
