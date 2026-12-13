// ------------------------------------------------------------------------------------------------
//                requestLedger.ts - The OpenCode requests a reply may still be written for, one writer each (D49) - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvent } from './events/stream.js';
import { nativeId, nativeRecord } from './events/types.js';
import type { OpenCodeReplyReceipt } from './requests/delivery.js';
import type { OpenCodeRequestReply } from './requests/types.js';

/** A request OpenCode holds open for a session, until OpenCode or the provider settles it. */
export interface OpenCodeOpenRequest {
  readonly kind: 'permission' | 'question';
  readonly sessionId: string;
  readonly nativeId: string;
}

const SETTLING_EVENTS = new Set(['permission.replied', 'form.replied', 'form.cancelled']);

/** The request a `permission.asked` or `form.created` opens. */
export function openCodeAskedRequest(event: OpenCodeEvent): OpenCodeOpenRequest | undefined {
  if (event.type !== 'permission.asked' && event.type !== 'form.created') return undefined;
  const source = event.type === 'form.created' ? nativeRecord(event.data.form) : event.data;
  const id = nativeId(source?.id);
  const sessionId = nativeId(source?.sessionID);
  return id && sessionId ? { kind: event.type === 'form.created' ? 'question' : 'permission', sessionId, nativeId: id } : undefined;
}

/** The request OpenCode settled with this event, whoever answered it. */
export function openCodeSettledRequestId(event: OpenCodeEvent): string | undefined {
  return SETTLING_EVENTS.has(event.type) ? nativeId(event.data.requestID) ?? nativeId(event.data.id) : undefined;
}

/** OpenCode's own refusal: `reject` for a permission, cancel for a question form. */
export function openCodeRefusal(request: OpenCodeOpenRequest): OpenCodeRequestReply {
  return request.kind === 'permission' ? { kind: 'permission', decision: 'reject' } : { kind: 'form_cancel' };
}

/** Nothing was written, so nothing was applied: OpenCode had already retired the request. */
const RETIRED: OpenCodeReplyReceipt = Object.freeze({ kind: 'refused', requestState: 'unavailable', reasonCode: 'opencode_request_retired' });

/**
 * Fed as events arrive, however fast the application reads them. Every native reply is written through `write`: none
 * once OpenCode retired the request, and one at a time per request, so a second writer waits for the first and writes
 * only if OpenCode still holds the request afterwards.
 */
export function createOpenCodeRequestLedger() {
  const open = new Map<string, OpenCodeOpenRequest>();
  const writing = new Map<string, Promise<unknown>>();
  return Object.freeze({
    record(request: OpenCodeOpenRequest): void { open.set(request.nativeId, request); },
    /** OpenCode retired it: a settling event, a 2xx to a reply, a "not found", or a pending list that no longer names it. */
    settled(id: string): void { open.delete(id); },
    /** OpenCode ended the session's execution, which drops every request it held without settling each one. */
    retireSession(sessionId: string): void {
      for (const request of [...open.values()]) if (request.sessionId === sessionId) open.delete(request.nativeId);
    },
    holds: (id: string) => open.has(id),
    requests: (): readonly OpenCodeOpenRequest[] => [...open.values()],
    async write(id: string, send: () => Promise<OpenCodeReplyReceipt>): Promise<OpenCodeReplyReceipt> {
      for (let first = writing.get(id); first; first = writing.get(id)) await first.catch(() => undefined);
      if (!open.has(id)) return RETIRED;
      const attempt = send();
      writing.set(id, attempt);
      try {
        return await attempt;
      } finally {
        if (writing.get(id) === attempt) writing.delete(id);
      }
    },
  });
}

export type OpenCodeRequestLedger = ReturnType<typeof createOpenCodeRequestLedger>;
