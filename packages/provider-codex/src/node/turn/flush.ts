// ------------------------------------------------------------------------------------------------
//                flush.ts - The one teardown every end of a turn runs before its terminal - Dependencies: mapperDeltas, publicationQueue, session
// ------------------------------------------------------------------------------------------------

import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';

import { codexHeldDeltaEvents } from '../mapperDeltas.js';
import type { CodexMappedMessage, CodexRuntimeMappingContext } from '../mapperTypes.js';
import { shouldDiscardSessionAfterError } from '../session/discard.js';
import type { CodexItemPublication, CodexItemSettlement, CodexTurnEnd } from './publicationQueue.js';

/**
 * Publishes what the ended scope still holds, then closes it: the text each of its streams held back, through
 * the credential guard, as its own item's text and in the order the streams opened; the withdrawal of each of
 * its requests still open (an approval's item stays live while its request waits); then each of its open items
 * with its latest snapshot (command, directory, exit code, duration and the rest), in the order it opened.
 * Every end runs it once: Codex's terminal for the turn or for a subagent's turn, the execution leaving without
 * one (Codex exiting, a mapping failure, the caller's cancel, the reader leaving, the session closing), and a
 * compaction that does not complete.
 */
export function codexTurnFlush(
  publication: CodexItemPublication,
  end: CodexTurnEnd,
  context: CodexRuntimeMappingContext,
  withdrawals: CodexMappedMessage['events'] = [],
): AgentProviderEventOutput[] {
  const thread = end.kind === 'process' ? undefined : end.kind === 'turn' ? context.providerThreadId : end.providerThreadId;
  return [
    ...codexHeldDeltaEvents((hold) => {
      if (thread !== undefined && hold.thread !== thread) return false;
      if (end.kind !== 'subagent_turn') return true;
      const turn = hold.source.params.turnId;
      return end.providerTurnId !== undefined && (turn === undefined || turn === end.providerTurnId);
    }, context),
    ...publication.accept(withdrawals, context),
    ...publication.settle(end, context),
  ];
}

/** An execution leaving on `error`: after one that stops the session's Codex, no subagent of it runs on either. */
export function codexErrorEnd(error: unknown, settlement: CodexItemSettlement): CodexTurnEnd {
  return shouldDiscardSessionAfterError(error) ? { kind: 'process' } : { kind: 'turn', settlement };
}

/** The flush follows everything the ending message carried, right before the turn's terminal event. */
export function codexBeforeTerminal(
  events: CodexMappedMessage['events'],
  flushed: readonly AgentProviderEventOutput[],
): AgentProviderEventOutput[] {
  const terminal = events.findIndex(({ event }) => event.type === 'turn.completed');
  const at = terminal < 0 ? events.length : terminal;
  return [...events.slice(0, at), ...flushed, ...events.slice(at)];
}
