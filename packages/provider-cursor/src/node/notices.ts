// ------------------------------------------------------------------------------------------------
//                notices.ts - Native warnings and degraded run state
// ------------------------------------------------------------------------------------------------

import type { CursorDisplay } from './display.js';
import { cursorError, record, string } from './native.js';
import type { CursorPublication, CursorReferences } from './publication.js';

export const cursorTrimmedSummaryNotice = 'Cursor saved a trimmed conversation and may have omitted earlier messages.';

export function createCursorNotices(pub: CursorPublication, display: CursorDisplay) {
  const published = new Set<string>();
  const terminal = new Set<string>();

  function publish(raw: string, refs?: CursorReferences) {
    const key = refs === undefined ? raw : JSON.stringify([refs.itemId, raw]);
    if (published.has(key)) return;
    published.add(key);
    const message = display.text('runtime.notice', raw, { trim: true });
    if (!message) return;
    const checkpoint = raw.includes('checkpoint may be unavailable after the process exits');
    pub.event('runtime.warning', {
      code: checkpoint ? 'cursor_checkpoint_unavailable' : 'cursor_native_notice',
      message,
      ...(checkpoint ? { context: { component: 'checkpoint', status: 'resume_unconfirmed' } } : {}),
    }, refs);
  }

  return {
    compactionFallback() {
      pub.event('runtime.warning', { code: 'cursor_compaction_trimmed', message: cursorTrimmedSummaryNotice });
    },
    status(status: unknown, value: unknown) {
      const raw = string(value);
      if (!raw) return;
      // Terminal status rows mirror the error returned by wait(), when it has one.
      if (status === 'ERROR' || status === 'CANCELLED' || status === 'EXPIRED') terminal.add(raw);
      else publish(raw);
    },
    toolTruncation(callId: unknown, args: unknown, result: unknown) {
      if (args !== true && result !== true) return;
      const refs = typeof callId === 'string' ? { itemId: callId } : undefined;
      if (args === true) publish('Cursor truncated native tool arguments.', refs);
      if (result === true) publish('Cursor truncated a native tool result.', refs);
    },
    toolResult(kind: string, outcome: Readonly<Record<string, unknown>>, refs?: CursorReferences) {
      if (kind === 'glob' || kind === 'grep') {
        const searchResults = [outcome, record(outcome.activeEditorResult), ...Object.values(record(outcome.workspaceResults)).map(record)];
        if (searchResults.some((search) => search.truncated === true || search.clientTruncated === true || search.ripgrepTruncated === true)) {
          publish('Cursor truncated a native search result.', refs);
        }
      } else if (kind === 'ls' && partialDirectory(outcome.directoryTreeRoot)) {
        publish('Cursor reported a partial directory tree.', refs);
      } else if (kind === 'read' && outcome.truncated === true) {
        publish('Cursor truncated the native file read.', refs);
      } else if (kind === 'recordScreen' && outcome.wasPriorRecordingCancelled === true) {
        publish('Cursor canceled a prior screen recording when it began this one.', refs);
      }
    },
    connection(value: unknown) {
      const connection = record(value);
      if (connection.state !== 'reconnecting') return;
      const attempt = typeof connection.attempt === 'number' && Number.isSafeInteger(connection.attempt) && connection.attempt > 0
        ? connection.attempt : undefined;
      const trigger = record(connection.trigger);
      const status = display.text('runtime.retry.errorClass', trigger.errorClass, { limit: 160, trim: true });
      const message = trigger.stallAborted === true
        ? 'Cursor is retrying after its transport stalled.' : 'Cursor is reconnecting.';
      pub.event('runtime.retrying', {
        owner: 'provider', ...(attempt === undefined ? {} : { attempt }),
        error: { ...cursorError('cursor_transport_retry', message, 'transport'), recovery: { kind: 'retry' },
          context: { component: 'transport', ...(status ? { status } : {}) } },
      });
    },
    finish(nativeError: unknown) {
      for (const raw of terminal) if (raw !== nativeError) publish(raw);
    },
  };
}

function partialDirectory(value: unknown) {
  const pending = [record(value)];
  while (pending.length) {
    const directory = pending.pop()!;
    if (directory.truncated === true || directory.childrenWereProcessed === false) return true;
    if (Array.isArray(directory.childrenDirs)) {
      for (const child of directory.childrenDirs) pending.push(record(child));
    }
  }
  return false;
}
