// ------------------------------------------------------------------------------------------------
//                requestAttribution.ts - Whether an OpenCode request reaches the application, by where its session belongs - Dependencies: none
// ------------------------------------------------------------------------------------------------

import type { OpenCodeEvent } from './events/stream.js';
import { openCodeExecutionEnd } from './ingressLedger.js';

/**
 * Where a session stands for this provider session:
 * - `tree`: the bound session, or a subagent below it that the provider follows;
 * - `ours`: below the bound session, past the followed-session limit;
 * - `other`: OpenCode answered that it belongs elsewhere: its ancestry ends at another root, or OpenCode, asked with
 *   this session's directory, does not hold it;
 * - `unknown`: OpenCode has not answered yet;
 * - `released`: OpenCode had not answered when a request of it could wait no longer.
 */
export type OpenCodeSessionPlacement = 'tree' | 'ours' | 'other' | 'unknown' | 'released';

/** The longest a request waits for OpenCode to say where its session belongs before it reaches the application unattributed. */
export const OPENCODE_ATTRIBUTION_WAIT_MS = 2_000;

/**
 * The one decision about a request's attribution, and it never refuses: `surface` (the application is given it),
 * `owner` (another client's request on an attached server, left for that client) or `wait` (at most
 * `OPENCODE_ATTRIBUTION_WAIT_MS`). Every session on a spawned server is this provider session's, since only it holds the
 * server's password; a request whose session OpenCode has not placed is the application's once the wait ends.
 */
export function openCodeRequestFate(placement: OpenCodeSessionPlacement, spawned: boolean): 'surface' | 'owner' | 'wait' {
  if (placement === 'unknown') return 'wait';
  return placement === 'other' && !spawned ? 'owner' : 'surface';
}

/** Events on which the turn withdraws a request or closes its subject: a settlement, its tool call's end, its session's stop. */
const ENDINGS = new Set(['permission.replied', 'form.replied', 'form.cancelled', 'session.tool.success', 'session.tool.failed']);

/** A session outside the tree whose request was surfaced sends the turn these, and nothing else. */
export function openCodeRequestEnding(event: OpenCodeEvent): boolean {
  return ENDINGS.has(event.type) || openCodeExecutionEnd(event) !== undefined;
}
