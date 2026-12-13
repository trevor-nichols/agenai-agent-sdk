// ------------------------------------------------------------------------------------------------
//                shellOutput.ts - Cursor's declared shell channels and their published positions
// ------------------------------------------------------------------------------------------------

import { compareHarnessVersions } from '@agen-ai/provider-kit';
import { record, type CursorNative } from './native.js';

const channels = ['stdout', 'stderr'] as const;

const toolResultFields = new Set(['status', 'value', 'error']);
const resultFields = new Set<string>(['stdout', 'stderr', 'exitCode', 'signal', 'executionTime']);
const cases = {
  stdout: new Set(['data']),
  stderr: new Set(['data']),
  start: new Set(['command', 'sandboxPolicy']),
  exit: new Set(['code', 'cwd', 'outputLocation', 'aborted', 'abortReason', 'localExecutionTimeMs', 'oomKill']),
};

export function cursorShellDelta(raw: unknown, native: CursorNative) {
  const event = record(raw);
  const value = record(event.value);
  switch (event.case) {
    case 'stdout':
    case 'stderr':
    case 'start':
    case 'exit': {
      const kind = event.case;
      if (Object.keys(event).some((key) => key !== 'case' && key !== 'value')
        || Object.keys(value).some((key) => !cases[kind].has(key))
        || ((kind === 'stdout' || kind === 'stderr') && typeof value.data !== 'string')
        || (kind === 'exit' && value.code !== undefined && (typeof value.code !== 'number'
          || !Number.isSafeInteger(value.code) || value.code < 0 || value.code > 0xffff_ffff))) {
        native.diagnosticOnce('cursor_shell_field_unknown');
      }
      if (kind === 'start') return { kind, value };
      if (kind === 'exit') return { kind, value };
      if (typeof value.data === 'string') return { kind, value: value.data };
      break;
    }
    default: native.diagnosticOnce('cursor_shell_field_unknown');
  }
  return undefined;
}

export function inspectCursorShellResult(raw: unknown, native: CursorNative) {
  const result = record(raw);
  const value = record(result.value);
  if (Object.keys(result).some((key) => !toolResultFields.has(key))
    || Object.keys(value).some((key) => !resultFields.has(key))) native.diagnosticOnce('cursor_shell_field_unknown');
}

// The native source of a model shell call's stdout and stderr text for a release: from 1.5.0 the
// SDK maps the agent stream's chunk by call ID, and its shell callback fires only for a run whose
// action is a shell command, which the SDK never constructs; before 1.5.0 the SDK drops chunks by
// call ID, so the callback is the only streaming source. An unknown release takes the newest rule.
export type CursorShellSource = 'identified' | 'callback';
export const cursorShellSource = (version: string | undefined): CursorShellSource =>
  version !== undefined && compareHarnessVersions(version, '1.5.0') === -1 ? 'callback' : 'identified';

// A channel's text comes from one native source, chosen by release (README "Shell sources"), and
// nothing compares text across sources. Its chunks advance the channel's position in order, each at
// its own offset within the source; a result is reconciled against that position only. A chunk
// publishes what lies past the position, which a result built from the same bytes may already
// carry, checked at the chunk's own offset. Once a final contradicts the position, or a chunk's
// bytes differ from the position at its offset, the positions no longer correspond, so that chunk
// and every later one publish whole and no output is lost. A channel is stdout, stderr or a stream
// the installed SDK names differently, which snapshots never carry.
export function createCursorShellOutput() {
  type State = { position: string; offset: number; final: boolean; contradicted: boolean; later?: string };
  const states = new Map<string, State>();
  const state = (channel: string) => {
    let current = states.get(channel);
    if (!current) states.set(channel, current = { position: '', offset: 0, final: false, contradicted: false });
    return current;
  };
  return {
    stream(channel: string, text: string) {
      const current = state(channel);
      const at = current.offset;
      current.offset += text.length;
      const overlap = Math.min(text.length, Math.max(0, current.position.length - at));
      current.contradicted ||= !current.position.startsWith(text.slice(0, overlap), at);
      const fresh = current.contradicted ? text : text.slice(overlap);
      current.position += fresh;
      return { fresh, contradicted: current.contradicted };
    },
    // A snapshot that extends the published text publishes its new suffix, and one the published
    // text already holds (equal, a prefix, empty) adds nothing. A final snapshot that contradicts
    // it is published whole as the command's final value, unless an earlier final copy stands.
    snapshot(value: Readonly<Record<string, unknown>>, final: boolean) {
      return channels.flatMap((channel) => {
        const snapshot = value[channel];
        if (typeof snapshot !== 'string') return [];
        const current = state(channel);
        if (snapshot.startsWith(current.position)) {
          const fresh = snapshot.slice(current.position.length);
          Object.assign(current, { position: snapshot, final: current.final || final, later: undefined });
          return fresh ? [{ channel, value: fresh, replace: false }] : [];
        }
        if (current.position.startsWith(snapshot)) {
          current.final ||= final;
          return [];
        }
        if (!final) {
          current.later = snapshot;
          return [];
        }
        if (current.final) return [];
        Object.assign(current, { position: snapshot, final: true, later: undefined, contradicted: true });
        return [{ channel, value: snapshot, replace: true }];
      });
    },
    later: () => ({ stdout: states.get('stdout')?.later, stderr: states.get('stderr')?.later }),
  };
}
