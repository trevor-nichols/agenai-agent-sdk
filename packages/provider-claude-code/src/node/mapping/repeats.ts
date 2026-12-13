// ------------------------------------------------------------------------------------------------
//                repeats.ts - Repeated native events: only an identical terminal repeat is dropped (checklist 4)
// ------------------------------------------------------------------------------------------------
// A terminal event (an assistant frame, a tool's result, a hook's response, a compaction boundary) that repeats one already
// published, in its native identity and its exact form, is a replay and is dropped; one that differs is published as a piece
// of its own. A repeated start (a stream block's, a tool call's, a hook's, a subagent run's) always opens a separate piece:
// the earlier keeps what it published, and nothing Claude sends is lost.

import { createHash } from 'node:crypto';

/** A native event's exact form, compared by digest so a session keeps no copy of what Claude wrote. */
export const claudeCodeEventDigest = (event: unknown): string => createHash('sha256').update(JSON.stringify(event) ?? 'undefined').digest('base64');

/** The terminal events one owner (a session's router) published, by native identity: a repeat is dropped only when identical. */
export function createClaudeCodeTerminalEvents() {
  const seen = new Map<string, string>();
  return Object.freeze({
    /** Whether `event` repeats, identically, the one last published under `identity`; otherwise it is recorded as that one. */
    repeated(identity: string, event: unknown): boolean {
      const digest = claudeCodeEventDigest(event);
      if (seen.get(identity) === digest) return true;
      seen.set(identity, digest);
      return false;
    },
  });
}

export type ClaudeCodeTerminalEvents = ReturnType<typeof createClaudeCodeTerminalEvents>;

/** The item id of a piece's `start`th start: the first keeps its own id, each later start a suffix of its own. */
export const claudeCodePieceId = (itemId: string, start: number): string => (start > 1 ? `${itemId}:start:${start}` : itemId);
