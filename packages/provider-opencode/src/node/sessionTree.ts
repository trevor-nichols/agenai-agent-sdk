// ------------------------------------------------------------------------------------------------
//                sessionTree.ts - The bound session's subagents and open requests as OpenCode holds them (R3, R4)
// ------------------------------------------------------------------------------------------------

import { OPENCODE_SESSION_TREE_LIMIT } from './constants.js';
import type { OpenCodeDescendant, OpenCodeEventRouter, OpenCodeOpenRequest } from './eventRouter.js';
import { nativeId, nativeRecord } from './events/types.js';
import type { OpenCodeNative } from './raw.js';
import { openCodeRefusal } from './requestLedger.js';
import type { OpenCodeRequestReply } from './requests/types.js';
import { OpenCodeTeardownError } from './teardown.js';
import { OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';

type Client = Pick<OpenCodeHttpClient, 'request'>;
/** An opening could not read every subagent session OpenCode holds in time: told to the turn it opened for, or the session's first. */
export const OPENCODE_ANCESTRY_UNREAD: unique symbol = Symbol('opencode.ancestry.unread');
/** OpenCode's record of a session (`Session.Info`). */
export type OpenCodeSessionRecord = NonNullable<ReturnType<typeof nativeRecord>>;

function list(value: OpenCodeNative | undefined): readonly OpenCodeNative[] {
  const data = nativeRecord(value)?.data;
  return Array.isArray(data) ? data : [];
}

function descendantOf(value: OpenCodeNative | undefined): Readonly<{ id: string; descendant: OpenCodeDescendant }> | undefined {
  const session = nativeRecord(value);
  const id = nativeId(session?.id);
  const parentId = nativeId(session?.parentID);
  return session && id && parentId ? { id, descendant: { parentId, title: session.title, tokens: session.tokens } } : undefined;
}

/**
 * A resumed session's subagents, from OpenCode's own session list filtered by parent (each entry's `parentID` is
 * checked, so a server that ignores the filter adds nothing), within the tree limit. Resolves whether every list was
 * read; a list that failed or missed its deadline is left out. A cancellation (`signal`, or the connection's) rejects.
 */
export async function restoreOpenCodeDescendants(client: Client, rootId: string, router: OpenCodeEventRouter, signal?: AbortSignal): Promise<boolean> {
  const parents = [rootId];
  let restored = 0;
  let complete = true;
  while (parents.length > 0 && restored < OPENCODE_SESSION_TREE_LIMIT) {
    const parentId = parents.shift()!;
    const sessions = await client.request({ operation: 'session.list', method: 'GET', path: '/api/session', query: { parentID: parentId },
      ...(signal ? { signal } : {}) }).catch((error: unknown) => {
      if (signal?.aborted || (error instanceof OpenCodeTransportError && error.category === 'canceled')) throw error;
      complete = false;
      return undefined;
    });
    for (const entry of list(sessions)) {
      const found = descendantOf(entry);
      if (!found || found.descendant.parentId !== parentId || !router.restore(found.id, found.descendant)) continue;
      parents.push(found.id);
      restored += 1;
    }
  }
  return complete;
}

/**
 * A session an opening resumes, read with the opening's other reads: OpenCode's record of it, which the resume needs and
 * so reads through `clients.native` under OpenCode's ordinary request timeout, and its subagents, a learning read through
 * `clients.learning` within the opening's budget (whether every list answered: one that did not is left out and warned of).
 */
export async function readOpenCodeResumedSession(clients: Readonly<{ native: Client; learning: Client }>, sessionId: string, router: OpenCodeEventRouter,
  directory: string, signal?: AbortSignal): Promise<Readonly<{ session: OpenCodeSessionRecord | undefined; ancestry: boolean }>> {
  router.bindRoot(sessionId, directory);
  const [session, ancestry] = await Promise.all([
    clients.native.request({ operation: 'session.get', method: 'GET', path: `/api/session/${encodeURIComponent(sessionId)}`, ...(signal ? { signal } : {}) })
      .then((value) => nativeRecord(nativeRecord(value)?.data)),
    restoreOpenCodeDescendants(clients.learning, sessionId, router, signal),
  ]);
  return { session, ancestry };
}

/**
 * Where OpenCode says a session belongs: `GET /api/session/{id}`. Undefined when OpenCode answers that the session has
 * no parent or does not exist; any other failure throws, because nothing was learned.
 */
export function openCodeSessionLookup(client: Client): (sessionId: string) => Promise<OpenCodeDescendant | undefined> {
  return async (sessionId) => {
    try {
      const session = await client.request({ operation: 'session.get', method: 'GET', path: `/api/session/${encodeURIComponent(sessionId)}` });
      return descendantOf(nativeRecord(session)?.data)?.descendant;
    } catch (error) {
      if (error instanceof OpenCodeTransportError && error.category === 'not_found') return undefined;
      throw error;
    }
  };
}

/** OpenCode's pending ids, or undefined when the list cannot be read whole: then it confirms nothing. */
function pendingIds(value: OpenCodeNative | undefined): readonly string[] | undefined {
  const data = nativeRecord(value)?.data;
  const ids = Array.isArray(data) ? data.map((entry) => nativeId(nativeRecord(entry)?.id)) : undefined;
  return ids?.every((id) => id !== undefined) ? ids as string[] : undefined;
}

/**
 * Before teardown, every request OpenCode lists as pending for the owned session tree and for every session whose request
 * the ledger holds (`GET /api/session/{id}/permission` and `/form`) gets its native reject or cancel, whether or not this
 * connection saw it asked; sessions whose ancestry OpenCode had not answered are asked about first. A ledger request
 * OpenCode no longer lists is settled without an answer. `strict` (an attached server, which keeps running) throws while
 * a session of unknown ancestry still holds a request back, when a list cannot be read whole, or when OpenCode still
 * lists any of them afterwards; otherwise a request whose list failed is answered anyway.
 */
export async function reconcileOpenCodeRequests(client: Client, router: OpenCodeEventRouter,
  reply: (request: OpenCodeOpenRequest, answer: OpenCodeRequestReply) => Promise<unknown>, strict: boolean): Promise<void> {
  if (!(await router.resolveAncestry()) && strict) throw new OpenCodeTeardownError('opencode_session_ancestry_unresolved');
  const sessions = [...new Set([...router.treeSessions(), ...router.openRequests().map((request) => request.sessionId)])];
  const unread = new Set<string>();
  const listPending = async (): Promise<OpenCodeOpenRequest[]> => {
    const found: OpenCodeOpenRequest[] = [];
    for (const sessionId of sessions) {
      for (const kind of ['permission', 'form'] as const) {
        try {
          const ids = pendingIds(await client.request({ operation: `session.${kind}.list`, method: 'GET',
            path: `/api/session/${encodeURIComponent(sessionId)}/${kind}` }));
          if (!ids) throw new OpenCodeTeardownError('opencode_request_list_unreadable');
          for (const id of ids) found.push({ kind: kind === 'permission' ? 'permission' : 'question', sessionId, nativeId: id });
        } catch (error) {
          if (strict) throw error;
          unread.add(`${sessionId}\u0000${kind}`);
        }
      }
    }
    return found;
  };
  const pending = await listPending();
  // OpenCode's own list makes a request it held before this connection saw it ask eligible for its refusal.
  for (const request of pending) router.ledger.record(request);
  const listed = new Set(pending.map((request) => request.nativeId));
  const unlisted = router.openRequests().filter((request) => !listed.has(request.nativeId));
  for (const request of unlisted) {
    if (!unread.has(`${request.sessionId}\u0000${request.kind === 'permission' ? 'permission' : 'form'}`)) router.ledger.settled(request.nativeId);
  }
  const answered = [...pending, ...unlisted.filter((request) => router.ledger.holds(request.nativeId))];
  await Promise.all(answered.map((request) => reply(request, openCodeRefusal(request)).catch(() => undefined)));
  if (strict && answered.length > 0 && (await listPending()).length > 0) throw new OpenCodeTeardownError('opencode_request_settlement_unconfirmed');
}
