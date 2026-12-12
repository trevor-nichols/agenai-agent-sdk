// ------------------------------------------------------------------------------------------------
//                shellStreams.ts - Route Cursor's streamed shell output to its command, once and in order
// ------------------------------------------------------------------------------------------------

import type { CursorNative } from './native.js';
import type { CursorPublication } from './publication.js';
import { createCursorShellOutput, cursorShellDelta } from './shellOutput.js';

const identifiedFields = new Set(['type', 'callId', 'modelCallId', 'stream', 'content']);

export interface CursorShellCall {
  completed: boolean;
  // Cursor has reported the command's final result.
  shellFinal?: true;
  shellOutput?: ReturnType<typeof createCursorShellOutput>;
}

export function createCursorShellStreams<Call extends CursorShellCall>(input: {
  calls: ReadonlyMap<string, Call>;
  pub: CursorPublication;
  native: CursorNative;
  isShell: (call: Call) => boolean;
  // The root call an identified chunk names, its item opened if no other evidence has yet.
  open: (callId: string) => { key: string; call: Call };
  onExit: (call: Call, value: Readonly<Record<string, unknown>>) => void;
}) {
  const { calls, pub, native, isShell } = input;

  // Each chunk of the chosen source publishes what its channel's position does not hold yet, under
  // its own call. A result is evidence of the output so far, so text after it still publishes and
  // is reported as late. While the positions correspond it continues the channel's stream, where a
  // protected value split by the result stays whole. After a contradicting final the chunks go on
  // with the source's own text past the replacement, in one late view per channel. A chunk by call
  // ID, which may be a resend with or without a result before it, a chunk after the result, and every
  // late-view chunk are pieces published apart, so D56's rule (4) guards a protected value's tail or
  // middle at each one's start.
  function stream(key: string, call: Call, channel: string, text: string, identified = false) {
    const late = call.shellFinal === true || call.completed;
    if (late) native.diagnosticOnce('cursor_shell_delta_late');
    if (call.completed) return;
    const { fresh, contradicted } = (call.shellOutput ??= createCursorShellOutput()).stream(channel, text);
    if (contradicted) native.diagnosticOnce('cursor_shell_delta_diverged');
    if (fresh) pub.delta(key, 'command_output', fresh, contradicted ? `${channel}\0late` : channel, identified || late || contradicted);
  }

  return {
    // Cursor's shell callback carries no call ID, so it attaches only to the one root shell call
    // still awaiting its result; with several, which one it belongs to is unknown. Its exit always
    // reports the command's exit, and its text is published only by a release whose chunks by call
    // ID do not exist.
    legacy(value: unknown) {
      const delta = cursorShellDelta(value, native);
      if (!delta || delta.kind === 'start') return;
      if (delta.kind !== 'exit' && native.shellSource === 'identified') { native.diagnosticOnce('cursor_shell_callback_unchosen'); return; }
      const open = [...calls].filter(([, call]) => !call.completed && !call.shellFinal && isShell(call));
      if (open.length !== 1) { native.diagnostic('cursor_shell_delta_unknown'); return; }
      const [key, call] = open[0]!;
      if (delta.kind === 'exit') input.onExit(call, delta.value);
      else stream(key, call, delta.kind, delta.value);
    },
    // Since 1.5.0 Cursor also streams a shell call's output by call ID, possibly before the call
    // starts or after its final result.
    identified(update: Readonly<Record<string, unknown>>) {
      const { callId, stream: name, content } = update;
      if (Object.keys(update).some((field) => !identifiedFields.has(field))) native.diagnosticOnce('cursor_shell_field_unknown');
      if (typeof callId !== 'string' || typeof content !== 'string') { native.diagnosticOnce('cursor_shell_field_unknown'); return; }
      // A stream Cursor names differently is reported once, and its text still streams in order.
      const declared = name === 'stdout' || name === 'stderr';
      if (!declared) native.diagnosticOnce('cursor_shell_field_unknown');
      const { key, call } = input.open(callId);
      if (!isShell(call)) native.diagnosticOnce('cursor_shell_delta_unknown');
      stream(key, call, declared ? name : `stream:${JSON.stringify(name ?? null)}`, content, true);
    },
  };
}
