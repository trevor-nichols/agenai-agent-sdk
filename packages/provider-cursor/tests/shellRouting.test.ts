// ------------------------------------------------------------------------------------------------
//                shellRouting.test.ts - Each streamed shell chunk reaches its own command, once and in order
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { CursorProviderOptions } from '../src/node/index.js';
import { cursorShellSource } from '../src/node/shellOutput.js';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

const args = { command: 'printf fixture' };
const delta = (payload: Record<string, unknown>): CursorSdkFixtureRow => ({ source: 'delta', payload } as CursorSdkFixtureRow);
const started = (callId: string) => delta({ type: 'tool-call-started', callId, modelCallId: 'model', toolCall: { type: 'shell', args } });
const chunk = (callId: string, stream: string, content: string) =>
  delta({ type: 'shell-tool-call-delta', callId, modelCallId: 'model', stream, content });
const legacy = (channel: string, data: string) => delta({ type: 'shell-output-delta', event: { case: channel, value: { data } } });
const completed = (callId: string, stdout: string, stderr = '') => delta({ type: 'tool-call-completed', callId, modelCallId: 'model',
  toolCall: { type: 'shell', args, result: { status: 'success', value: { exitCode: 0, stdout, stderr, executionTime: 1, signal: '' } } } });

// Each published command-output chunk, paired with the call ID of the command it belongs to.
async function commandOutput(rows: CursorSdkFixtureRow[], version = '1.5.2', options: CursorProviderOptions = {}) {
  const diagnostics: string[] = [];
  const sdk = createScriptedCursorSdk({ ...compatibility, version, rows, recordedStream: true });
  const { registry, instance } = await open({ settingSources: [], ...options, sdk: async () => sdk,
    onDiagnostic({ reasonCode }) { diagnostics.push(reasonCode); } });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const calls = new Map(output.flatMap((event) => event.type === 'item.started' ? [[event.payload.itemId, event.providerRefs?.itemId]] : []));
    const timeline = output.flatMap((event) => event.type !== 'content.delta' ? []
      : event.payload.streamKind === 'command_output' ? [[calls.get(event.payload.itemId), event.payload.delta]]
        : event.payload.streamKind === 'assistant_text' ? [['assistant', event.payload.delta]] : []);
    return { chunks: timeline.filter(([label]) => label !== 'assistant'), timeline, diagnostics, output };
  } finally { await registry.dispose(); }
}
const assistant = (text: string) => delta({ type: 'text-delta', text });

test('a stream Cursor names differently is reported once, and its text still streams in order', async () => {
  const seen = await commandOutput([started('A'), chunk('A', 'future-stream', 'live '), chunk('A', 'future-stream', 'more '),
    chunk('A', 'stderr', 'later'), completed('A', '', 'later')]);
  assert.deepEqual(seen.chunks, [['A', 'live '], ['A', 'more '], ['A', 'later']]);
  assert.equal(seen.diagnostics.filter((code) => code === 'cursor_shell_field_unknown').length, 1);
});

test('a chunk that arrives before its call starts publishes at once, in native order', async () => {
  const seen = await commandOutput([chunk('A', 'stdout', 'early '), assistant('middle'),
    started('A'), chunk('A', 'stdout', 'later'), completed('A', 'early later')]);
  assert.deepEqual(seen.timeline, [['A', 'early '], ['assistant', 'middle'], ['A', 'later']]);
});

test('a legacy stdout mirror leaves a stream Cursor names differently to publish', async () => {
  const seen = await commandOutput([started('A'), legacy('stdout', 'out'), chunk('A', 'stdout', 'out'),
    chunk('A', 'future-console', 'unique-console'), completed('A', 'out', 'end-err')]);
  assert.deepEqual(seen.chunks, [['A', 'out'], ['A', 'unique-console'], ['A', 'end-err']]);
});

test('output by call ID publishes whatever its count, size or start, and a full final result repeats none of it', async () => {
  const many = Array.from({ length: 300 }, () => chunk('A', 'stdout', 'a'));
  const large = 'x'.repeat(1024 * 1024 + 1);
  const seen = await commandOutput([...many, chunk('B', 'future-console', large), chunk('A', 'stdout', 'missing-middle'),
    started('A'), chunk('A', 'stdout', 'live-tail'), completed('A', 'a'.repeat(300) + 'missing-middle' + 'live-tail', 'end-err'),
    chunk('orphan', 'stdout', 'never-started'), assistant('later')]);
  const text = (id: string) => seen.chunks.filter(([label]) => label === id).map(([, value]) => value).join('');
  assert.deepEqual([text('A'), text('B').length, text('orphan')],
    ['a'.repeat(300) + 'missing-middle' + 'live-tail' + 'end-err', large.length, 'never-started']);
  assert.deepEqual(seen.timeline.slice(-2), [['orphan', 'never-started'], ['assistant', 'later']]);
  assert.equal(seen.diagnostics.includes('cursor_shell_delta_unknown'), false);
});

test('a final result\'s new text publishes when it arrives, before later assistant text', async () => {
  const seen = await commandOutput([started('A'), chunk('A', 'stdout', 'live'), completed('A', 'live-suffix', 'end-err'),
    assistant('after-result')]);
  assert.deepEqual(seen.timeline, [['A', 'live'], ['A', '-suffix'], ['A', 'end-err'], ['assistant', 'after-result']]);
});

test('after a call\'s result, text it already carried publishes nothing, new text still publishes, and both are late', async () => {
  const seen = await commandOutput([started('A'), completed('A', 'out'), chunk('A', 'stdout', 'out'), chunk('A', 'stdout', '-more')]);
  assert.deepEqual(seen.chunks, [['A', 'out'], ['A', '-more']]);
  assert.equal(seen.diagnostics.filter((code) => code === 'cursor_shell_delta_late').length, 1);
});

const mirror = (callId: string, stdout: string) => ({ source: 'message', payload: { type: 'tool_call', agent_id: compatibility.agentId,
  run_id: compatibility.result.id, call_id: callId, name: 'shell', status: 'completed', args,
  result: { status: 'success', value: { exitCode: 0, stdout, stderr: '', executionTime: 1, signal: '' } } } }) as CursorSdkFixtureRow;

test('a result and its stream mirror leave the command open for output that is still arriving', async () => {
  for (const stream of ['stdout', 'future-console']) {
    const seen = await commandOutput([started('A'), completed('A', ''), mirror('A', ''), chunk('A', stream, 'tail')]);
    assert.deepEqual(seen.chunks, [['A', 'tail']], stream);
    assert.equal(seen.diagnostics.filter((code) => code === 'cursor_shell_delta_late').length, 1, stream);
  }
});

// Before 1.5.0 the callback is the release's only source of shell text.
test('before 1.5.0, with two commands running, a callback chunk without a call ID claims neither', async () => {
  const seen = await commandOutput([started('A'), started('B'), legacy('stdout', 'first-A'),
    completed('A', 'first-A'), completed('B', 'first-B')], '1.4.2');
  assert.deepEqual(seen.chunks, [['A', 'first-A'], ['B', 'first-B']]);
  assert(seen.diagnostics.includes('cursor_shell_delta_unknown'));
});

// From 1.5.0 chunks by call ID carry the text, and the callback's is never republished, whatever it says.
test('from 1.5.0 callback text is never published, so text that recurs in the output is never lost to it', async () => {
  const seen = await commandOutput([started('A'), chunk('A', 'stdout', 'hello wor'), legacy('stdout', 'l'),
    chunk('A', 'stdout', 'ld\n'), completed('A', 'hello world\n')]);
  assert.deepEqual(seen.chunks, [['A', 'hello wor'], ['A', 'ld\n']]);
  assert.equal(seen.diagnostics.filter((code) => code === 'cursor_shell_callback_unchosen').length, 1);
});

test('after a final equal to the published text, a later chunk adds only what lies past it', async () => {
  const seen = await commandOutput([started('A'), chunk('A', 'stdout', 'head'), legacy('stdout', 'tail'),
    completed('A', 'head'), chunk('A', 'stdout', 'tail')]);
  assert.deepEqual(seen.chunks, [['A', 'head'], ['A', 'tail']]);
});

// The source follows the reported version only: before 1.5.0 the callback; from it, and for a
// version that is missing, unparseable or newer, chunks by call ID.
test('a release before 1.5.0 takes the callback, and any other, an unknown one included, chunks by call ID', async () => {
  assert.deepEqual(['1.4.2', '1.4.99', '1.5.0', '1.5.2', '2.0.0', 'nightly', undefined].map(cursorShellSource),
    ['callback', 'callback', 'identified', 'identified', 'identified', 'identified', 'identified']);
  const unknown = await commandOutput([started('A'), chunk('A', 'stdout', 'by id\n'), legacy('stdout', 'callback\n'),
    completed('A', 'by id\n')], 'nightly');
  assert.deepEqual(unknown.chunks, [['A', 'by id\n']]);
  assert.equal(unknown.diagnostics.filter((code) => code === 'cursor_shell_callback_unchosen').length, 1);
});

// From 1.5.0 the callback's text is unchosen, but its exit still reports the command's exit.
test('from 1.5.0 the callback\'s exit still reports the command\'s exit code', async () => {
  const seen = await commandOutput([started('A'), chunk('A', 'stdout', 'x\n'),
    delta({ type: 'shell-output-delta', event: { case: 'exit', value: { code: 3 } } })]);
  const items = seen.output.filter((event) => (event.type === 'item.updated' || event.type === 'item.completed')
    && event.payload.itemKind === 'command_execution');
  assert(JSON.stringify(items).includes('"exitCode":3'), JSON.stringify(items));
});

// Text after a result that the output extends continues the channel's stream, so a protected value
// the result split stays whole; it never moves to the late view.
test('a key split by a prefix result stays whole in the channel\'s stream', async () => {
  const output = `out ${fakeKey} end\n`;
  for (const at of [5, 9, 20]) {
    const seen = await commandOutput([started('A'), chunk('A', 'stdout', output.slice(0, at)), completed('A', output.slice(0, at)),
      chunk('A', 'stdout', output.slice(at))], '1.5.2', { credentials: { apiKey: fakeKey } });
    assert.equal(seen.chunks.map(([, text]) => text).join(''), 'out [REDACTED] end\n', `split at ${at}`);
  }
});

// Review 44 A's L2 shape: with stderr between the halves the public stream no longer joins them, so
// only stdout's own stream keeps the key whole.
test('a key split by a prefix result, with stderr between its halves, stays whole in stdout\'s stream', async () => {
  const output = `out ${fakeKey} end\n`;
  for (const at of [9, 14, 18, 24]) {
    const seen = await commandOutput([started('A'), chunk('A', 'stdout', output.slice(0, at)), completed('A', output.slice(0, at), 'err\n'),
      chunk('A', 'stderr', 'err\n'), chunk('A', 'stdout', output.slice(at))], '1.5.2', { credentials: { apiKey: fakeKey } });
    const shown = seen.chunks.map(([, text]) => text).join('');
    for (let size = 4; size <= fakeKey.length; size++) for (let from = 0; from + size <= fakeKey.length; from++) {
      assert(!shown.includes(fakeKey.slice(from, from + size)), `split at ${at}: ${JSON.stringify(seen.chunks)}`);
    }
  }
});

// After a contradicting final the source's chunks are a value of their own, apart from the final's
// text, in their channel's late view (L1): with stderr between them, a key the final starts and a
// late chunk ends is two values, so the final's head under half the key settles on its own and the
// chunk's tail is replaced.
test('after a contradicting final the late chunks are their own view, apart from the final\'s text', async () => {
  const seen = await commandOutput([started('A'), chunk('A', 'stdout', 'zz\n'), completed('A', `out ${fakeKey.slice(0, 5)}`),
    chunk('A', 'stderr', 'err\n'), chunk('A', 'stdout', `${fakeKey.slice(5)} end\n`)], '1.5.2', { credentials: { apiKey: fakeKey } });
  assert.equal(seen.chunks.map(([, text]) => text).join(''), `zz\nout ${fakeKey.slice(0, 5)}err\n[REDACTED] end\n`);
});

test('after a contradicting first final, every later chunk publishes, so no output is lost', async () => {
  const seen = await commandOutput([started('A'), chunk('A', 'stdout', 'line1\n'), completed('A', 'different\n'),
    chunk('A', 'stdout', 'ok\n'), chunk('A', 'stdout', 'ok\n'), chunk('A', 'stdout', 'e')]);
  assert.deepEqual(seen.chunks, [['A', 'line1\n'], ['A', 'different\n'], ['A', 'ok\n'], ['A', 'ok\n'], ['A', 'e']]);
  assert.equal(seen.diagnostics.filter((code) => code === 'cursor_shell_delta_diverged').length, 1);
});
