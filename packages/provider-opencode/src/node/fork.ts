// ------------------------------------------------------------------------------------------------
//                fork.ts - OpenCode's own session fork, through a turn the application names (D29)
// ------------------------------------------------------------------------------------------------

import { OPENCODE_ROUTES, openCodeOffers } from './advertisement.js';
import { nativeId, nativeRecord } from './events/types.js';
import type { OpenCodeHttpClient } from './transport/client.js';

/** A fork that could not start: nothing was created in OpenCode. */
export class OpenCodeForkError extends Error {
  constructor(readonly reasonCode: string) {
    super('OpenCode could not fork the session.');
    this.name = 'OpenCodeForkError';
  }
}

/** The session to fork and the turn to fork through, named by the history anchor its turn published (its prompt's message id). */
export interface OpenCodeForkSource {
  readonly sessionId: string;
  readonly anchor: string;
}

const PAGE_LIMIT = 200;
const MAX_PAGES = 500;

/**
 * The prompt that follows the anchor turn: OpenCode's fork copies history before it. Undefined when the anchor turn is
 * the session's last. OpenCode lists user messages oldest first, a page at a time (`GET /api/session/{id}/message`).
 */
async function nextPrompt(client: Pick<OpenCodeHttpClient, 'request'>, source: OpenCodeForkSource, signal?: AbortSignal): Promise<string | undefined> {
  let cursor: string | undefined;
  let seen = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const answer = nativeRecord(await client.request({ operation: 'session.message.list', method: 'GET',
      path: `/api/session/${encodeURIComponent(source.sessionId)}/message`,
      query: cursor ? { cursor, type: 'user' } : { order: 'asc', type: 'user', limit: String(PAGE_LIMIT) }, ...(signal ? { signal } : {}) }));
    const messages = Array.isArray(answer?.data) ? answer.data : [];
    for (const entry of messages) {
      const message = nativeRecord(entry);
      if (message?.type !== 'user') continue;
      const id = nativeId(message.id);
      if (seen && id) return id;
      if (id === source.anchor) seen = true;
    }
    cursor = nativeId(nativeRecord(answer?.cursor)?.next);
    if (!cursor) break;
  }
  if (!seen) throw new OpenCodeForkError('opencode_fork_anchor_unknown');
  return undefined;
}

/**
 * OpenCode's `POST /api/session/{id}/fork` copying the source's history through the anchor turn into a new session.
 * Refused, with nothing created, when the installed OpenCode does not publish the route or no longer holds the turn.
 */
export async function openCodeForkRequest(client: Pick<OpenCodeHttpClient, 'request'>, source: OpenCodeForkSource,
  signal?: AbortSignal): Promise<Readonly<{ operation: string; path: string; body: Readonly<Record<string, unknown>> }>> {
  if (!await openCodeOffers(client, OPENCODE_ROUTES.fork, signal)) throw new OpenCodeForkError('opencode_fork_unavailable');
  const before = await nextPrompt(client, source, signal);
  return Object.freeze({ operation: 'session.fork', path: `/api/session/${encodeURIComponent(source.sessionId)}/fork`,
    body: Object.freeze(before ? { before } : {}) });
}
