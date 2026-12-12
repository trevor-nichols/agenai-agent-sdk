// ------------------------------------------------------------------------------------------------
//                eventSessions.ts - The OpenCode session each event belongs to, a shell's included - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import type { OpenCodeEvent } from './events/stream.js';
import { nativeCount, nativeId, nativeRecord, nativeSessionIdOf } from './events/types.js';
import type { OpenCodeRawText } from './raw.js';
import { recentStrings } from './recentStrings.js';
import { OPENCODE_SHELL_STATUS } from './tolerance.js';

export interface OpenCodeEventSessions {
  /** The session an event names, or for `shell.exited`, which names only its shell, the session `shell.created` named. */
  readonly of: (event: OpenCodeEvent) => string | undefined;
  /**
   * Whether this session event is a replay: one OpenCode sent already, identical, under the same
   * native ID, whatever its kind. An event reusing an ID with other content is new, that content then a replay if sent
   * again, and one without an ID is never a replay (a later execution's end reads as the earlier one's): a start of
   * either kind opens a separate piece.
   */
  readonly replayed: (event: OpenCodeEvent) => boolean;
}

/** Characters of the native event IDs a server's session events arrived under (with their digests) that are remembered, the oldest dropped first. */
const OPENCODE_EVENT_IDS_KEPT = 256 * 1_024;

export function createOpenCodeEventSessions(): OpenCodeEventSessions {
  const shells = new Map<string, string>();
  const arrived = recentStrings<undefined>(OPENCODE_EVENT_IDS_KEPT);
  return Object.freeze({
    replayed(event: OpenCodeEvent) {
      if (event.id === undefined) return false;
      // Each content an ID arrived with is remembered on its own: any of them sent again is a replay (review 34 A).
      const digest = createHash('sha256').update(event.type).update('\0').update(JSON.stringify(event.data) ?? '').digest('base64');
      const key = `${event.id}\0${digest}`;
      if (arrived.has(key)) return true;
      arrived.set(key);
      return false;
    },
    of(event: OpenCodeEvent) {
      const exitId = event.type === 'shell.exited' ? nativeId(event.data.id) : undefined;
      const sessionId = nativeSessionIdOf(event) ?? (exitId ? shells.get(exitId) : undefined);
      const created = event.type === 'shell.created' ? nativeId(nativeRecord(event.data.info)?.id) : undefined;
      if (created && sessionId) shells.set(created, sessionId);
      if (exitId) {
        const status = OPENCODE_SHELL_STATUS.read(event.data.status);
        if (status === 'failed' || (status === 'exited' && Number.isSafeInteger(event.data.exit))) shells.delete(exitId);
      }
      return sessionId;
    },
  });
}

/** Native shell fields used by the tool outcome and command item. */
export interface OpenCodeShellEvidence {
  readonly command?: OpenCodeRawText;
  readonly cwd?: OpenCodeRawText;
  readonly status?: unknown;
  readonly exit?: unknown;
  readonly signal?: unknown;
  readonly started?: number;
  readonly durationMs?: number;
}

/** The shell exit's event time is the only completion timestamp it sends. */
export function openCodeShellEvidence(event: OpenCodeEvent, previous?: OpenCodeShellEvidence): OpenCodeShellEvidence {
  if (event.type === 'shell.created') {
    const info = nativeRecord(event.data.info);
    const time = nativeRecord(info?.time);
    const started = nativeCount(time?.started);
    const completed = nativeCount(time?.completed);
    const durationMs = started === undefined || completed === undefined ? undefined : nativeCount(completed - started);
    return { ...previous,
      ...(typeof info?.command === 'string' ? { command: info.command } : {}),
      ...(typeof info?.cwd === 'string' ? { cwd: info.cwd } : {}),
      status: info?.status, exit: info?.exit, signal: info?.signal,
      ...(started === undefined ? {} : { started }), ...(durationMs === undefined ? {} : { durationMs }),
    };
  }
  const durationMs = previous?.started === undefined || event.created === undefined ? undefined : nativeCount(event.created - previous.started);
  return { ...previous, status: event.data.status,
    ...(event.data.exit === undefined ? {} : { exit: event.data.exit }), ...(durationMs === undefined ? {} : { durationMs }) };
}
