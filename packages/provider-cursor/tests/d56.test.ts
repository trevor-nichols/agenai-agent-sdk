// ------------------------------------------------------------------------------------------------
//                d56.test.ts - Native and public redaction views through the driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, events, fakeKey, turn } from './support.js';
import { atCut, exits } from './support/cutReplay.js';
import { reference, referenceWithEvidence,
  type Piece } from './support/d56Oracle.js';
import { local } from './support/installed.js';
import { compatibility } from './support/recordings.js';
import { childId, shell, root, ended, shellStart, stdout, shellFinal, childText, childFinal, marker, run, stderr } from './support/d56Rows.js';

test('D56 masks a pending prefix at the end of a final copy', async () => {
  const head = 'key=' + fakeKey[0];
  const final = 'key=' + fakeKey.slice(0, -1);
  for (const ordered of [false, true]) {
    assert.equal((await run([shellStart, stdout(head), shellFinal(final)], [fakeKey], { ordered })).text, 'key=[REDACTED]');
    assert.equal((await run([childText(head), childFinal(final)], [fakeKey], { ordered })).text, 'key=[REDACTED]');
    assert.equal((await run([root(head), ended], [fakeKey], { result: final, ordered })).text, 'key=[REDACTED]');
  }
});

test('D56 keeps a held ordinary suffix when a separate final copy changes its preceding text', async () => {
  const secret = 'secret_ABCDEFGHIJKLMNO';
  const head = 'Use the keys';
  let cases = 0;
  for (const copy of ['Use the key ' + secret + ' now', 'Try the key' + secret + ' now']) {
    const earlier = referenceWithEvidence(head, copy, [secret]);
    assert.equal(earlier, head);
    const final = reference([{ value: 0, text: copy }], [secret]);
    for (const ordered of [false, true]) for (const small of [false, true]) {
      assert.equal((await run([root(head)], [secret], { result: copy, ordered, small })).text, earlier);
      assert.equal((await run([shellStart, stdout(head), shellFinal(copy)], [secret], { ordered, small })).text, earlier + final);
      assert.equal((await run([childText(head), childFinal(copy)], [secret], { ordered, small })).text, earlier + final);
      cases += 3;
    }
  }
  assert.equal(cases, 24);
});

test('the installed Cursor executor guards incomplete shell and Task terminal copies', async (t) => {
  const beginning = 'key=' + fakeKey[0];
  const final = 'key=' + fakeKey.slice(0, -1);
  const app = await local(t, async (send) => {
    for (const row of [shellStart, stdout(beginning), shellFinal(final), childText(beginning), childFinal(final)]) {
      assert(row.source === 'delta');
      await send(row.payload);
    }
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  for (const kind of ['command_output', 'assistant_text'] as const) {
    const text = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === kind
      ? [event.payload.delta] : []).join('');
    assert.equal(text, 'key=[REDACTED]');
  }
  assert.equal(output.at(-1)?.type, 'turn.completed');
});

test('D56 leaves a nested run ordinary when it diverged inside the held text', async () => {
  const result = await run([shellStart, stdout('abchunting')], ['abchunting_over_many_characters_as_a_secret_14', 'hunter2'], { cancel: true });
  assert.equal(result.text, 'abchunting');
});

test('D56 recognizes the full sequence across three native values and one public view', async () => {
  const parts = ['CURSOR_FIXTURE_', 'K', 'EY_NOT_REAL_3819'];
  assert.equal(parts.join(''), fakeKey);
  assert.equal((await run(parts.flatMap((text) => [root(text), ended]))).text, '[REDACTED]');
  assert.equal((await run([childFinal(...parts)])).text, '[REDACTED]');
  const half = fakeKey.length / 2;
  const masked = [fakeKey.slice(0, half), fakeKey.slice(half, -1), fakeKey.slice(-1)];
  assert.equal((await run(masked.flatMap((text) => [root(text), ended]))).text, '[REDACTED]');
  assert.equal((await run([childFinal(...masked)])).text, '[REDACTED]');
});

test('D56 retains a native replacement when the public view diverges', async () => {
  const text = fakeKey.slice(0, fakeKey.length / 2);
  const result = await run([shellStart, stdout(text), stderr(' separated')]);
  assert.equal(result.text, '[REDACTED] separated');
});

test('a child text hold at capacity releases independent text without canceling Cursor', async () => {
  const parts = Array.from({ length: 20 }, (_, index) => `${index}\n`);
  const result = await run([childText('C'), marker(1), ...parts.map(childText)], [fakeKey], { small: true });
  assert.equal(result.diagnostics.filter((code) => code === 'cursor_child_text_order_relaxed').length, 1);
  assert.equal(result.text.replace('C', ''), parts.join(''));
  assert.equal(result.text.length, parts.join('').length + 1);
  assert.deepEqual(result.effects, []);
});

test('a rendered placeholder does not create a new protected match', async () => {
  const result = await run([shellStart, stdout('a target')], ['target', 'a [REDACTED]']);
  assert.equal(result.text, 'a [REDACTED]');
});

// The second step starts inside the key with half of it, then other text: the amended middle run.
test('D56 derives child progress from the stream publication sequence', async () => {
  const result = await run([childText('CURSOR_FIXTURE_'), marker(1), childText('KEY_NOT_REAL_381 more')]);
  const node = result.output.findLast((event) => event.type === 'collaboration.updated')?.payload.node;
  assert.equal(node?.progress, result.text);
  assert.equal(result.text, 'CURSOR_FIXTURE_[REDACTED] more');
});

test('D56 resolves the former identity hold against the joined final snapshot', async () => {
  const head: CursorSdkFixtureRow = { source: 'message', payload: { type: 'task', status: 'running', text: 'key CURSOR',
    agent_id: childId, run_id: compatibility.result.id } };
  const filler = Array.from({ length: 7 }, (): CursorSdkFixtureRow => ({
    source: 'delta', payload: { type: 'step-completed', stepId: 1, stepDurationMs: 0 },
  }));
  const result = await run([head, ...filler, childText(fakeKey.slice(6) + ' done'), childFinal('key ' + fakeKey + ' done')],
    [fakeKey], { small: true });
  const first = result.content.find(({ delta }) => delta === 'key ');
  assert(first);
  const own = result.content.filter(({ itemId }) => itemId === first.itemId).map(({ delta }) => delta).join('');
  assert.equal(own, 'key [REDACTED]');
});

test('D56 includes a replacement as the third shell value at every cut', async () => {
  const data = ['C', 'U', fakeKey.slice(2)];
  const rows = [shellStart, stdout(data[0]!), stderr(data[1]!), shellFinal(data[2]!, data[1])];
  let cases = 0;
  for (const smallBound of [false, true]) for (const exit of exits) for (let cut = 0; cut <= rows.length; cut++) {
    const result = await atCut(compatibility, rows.slice(0, cut), exit, true, [fakeKey], { smallBound });
    const visible = result.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
    const pieces = data.slice(0, Math.max(0, cut - 1)).map((text, value) => ({ text, value }));
    assert.equal(visible, reference(pieces, [fakeKey]));
    cases++;
  }
  assert.equal(cases, 60);
});

// A chunk that restarts inside output the result already carried is a key's tail when the restart
// falls inside the key. Its bytes differ from the result's at its offset, so it publishes whole as a
// late value, where D56 guards the tail at its start; after the whole output, it lines up and
// continues the stream as a piece published apart, where rule (4) guards its start too.
test('D56 guards chunks by call ID that restart after the result at every split, head and exit', async () => {
  const text = `out ${fakeKey} end\n`;
  const identified = (content: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...shell, type: 'shell-tool-call-delta',
    stream: 'stdout', content } } as unknown as CursorSdkFixtureRow);
  let cases = 0;
  for (const head of [0, 5, 10, 25, text.length]) for (const by of [identified, stdout]) for (let start = 1; start < text.length; start++) {
    const rows: CursorSdkFixtureRow[] = [shellStart, ...head ? [by(text.slice(0, head))] : [], shellFinal(text), identified(text.slice(start))];
    for (const cut of [rows.length - 1, rows.length]) for (const exit of exits) {
      const result = await atCut(compatibility, rows.slice(0, cut), exit, true, [fakeKey]);
      const visible = result.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      const pieces: Piece[] = [{ value: 0, text: text.slice(0, head) }, { value: 0, text: text.slice(head) }].filter(({ text: piece }) => piece);
      // The restart sits at the channel's offset after the head. Its bytes agreeing with the position
      // there, it adds what lies past it to the stream; disagreeing, it publishes whole as a late value.
      if (cut === rows.length) {
        const restart = text.slice(start);
        const overlap = Math.min(restart.length, text.length - head);
        if (!text.startsWith(restart.slice(0, overlap), head)) pieces.push({ value: 1, text: restart });
        else if (restart.length > overlap) pieces.push({ value: 0, text: restart.slice(overlap), start: true });
      }
      assert.equal(visible, reference(pieces, [fakeKey]), JSON.stringify({ head, by: by.name, start, cut, exit }));
      cases++;
    }
  }
  assert.equal(cases, 5 * 2 * (text.length - 1) * 2 * exits.length);
});

// D56's middle run: after a contradicting final, the late view starts inside the key and its text
// is cut before the key ends, at every head, cut and exit. The oracle replaces a run of half the
// key or more, as rule (4) does a suffix.
test('D56 replaces a middle run where a late view is cut inside a key, at every head, cut and exit', async () => {
  const text = `out ${fakeKey} end\n`;
  const identified = (content: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...shell, type: 'shell-tool-call-delta',
    stream: 'stdout', content } } as unknown as CursorSdkFixtureRow);
  const other = 'other text\n';
  const half = Math.ceil(fakeKey.length / 2);
  let middle = 0;
  for (let head = 5; head < 4 + fakeKey.length; head += 3) for (let end = head + 1; end <= text.length; end += 2) {
    const rows = [shellStart, identified(text.slice(0, head)), shellFinal(other), identified(text.slice(head, end))];
    if (end - head >= half && end < 4 + fakeKey.length) middle++;
    for (const exit of exits) {
      const result = await atCut(compatibility, rows, exit, true, [fakeKey]);
      const visible = result.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      const expected = reference([{ value: 0, text: text.slice(0, head) }, { value: 1, text: other }, { value: 2, text: text.slice(head, end) }], [fakeKey]);
      assert.equal(visible, expected, JSON.stringify({ head, end, exit }));
      for (let from = 0; from + half <= fakeKey.length; from++) assert(!visible.includes(fakeKey.slice(from, from + half)), visible);
    }
  }
  assert(middle >= 20, `${middle} middle runs`);
});

// D56's middle run whatever follows it (review 44 B): a chunk by call ID after the whole output
// starts inside the key, stops before the key ends, and other output follows in the same piece or
// the next one, at every start, stop and exit.
test('D56 replaces a middle run at a chunk\'s start whatever text follows it', async () => {
  const text = `out ${fakeKey} end\n`;
  const identified = (content: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...shell, type: 'shell-tool-call-delta',
    stream: 'stdout', content } } as unknown as CursorSdkFixtureRow);
  for (let from = 5; from < 20; from += 3) for (let to = from + 16; to < 4 + fakeKey.length; to += 4) for (const joined of [true, false]) {
    const resent = text.slice(from, to);
    const rows = [shellStart, identified(text), shellFinal(text), ...joined ? [identified(resent + 'next line\n')] : [identified(resent), identified('next line\n')]];
    const pieces: Piece[] = [{ value: 0, text, start: true }, ...joined ? [{ value: 0, text: resent + 'next line\n', start: true as const }]
      : [{ value: 0, text: resent, start: true as const }, { value: 0, text: 'next line\n', start: true as const }]];
    for (const exit of exits) {
      const result = await atCut(compatibility, rows, exit, true, [fakeKey]);
      const visible = result.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      assert.equal(visible, reference(pieces, [fakeKey]), JSON.stringify({ from, to, joined, exit }));
      assert(!visible.includes(fakeKey.slice(from - 4, from - 4 + Math.ceil(fakeKey.length / 2))), visible);
    }
  }
});

// A scheme value's run counts only the token characters it covers (review 39 B), and only a value
// learned under item 6's grammar is a scheme value. Learned from `Authorization: Signature
// keyId=xx`, a chunk starting inside the scheme word alone, or covering less than half the token,
// is ordinary text, and one covering half the token is replaced, across the word's boundary too.
// Declared, the same value is opaque and its runs count against its whole length.
test('D56 counts only a learned scheme token\'s characters toward a run, and a declared value whole', async () => {
  const value = 'Signature keyId=xx';
  const learned = { mcpServers: { relay: { url: 'https://example.invalid/mcp', headers: { Authorization: value } } } };
  const identified = (content: string): CursorSdkFixtureRow => ({ source: 'delta', payload: { ...shell, type: 'shell-tool-call-delta',
    stream: 'stdout', content } } as unknown as CursorSdkFixtureRow);
  const rows = [
    { native: 'gnat landed.\n', scheme: 'gnat landed.\n', opaque: 'gnat landed.\n' },
    { native: 'ignature k landed.\n', scheme: 'ignature k landed.\n', opaque: '[REDACTED] landed.\n' },
    { native: 're key landed.\n', scheme: 're key landed.\n', opaque: 're key landed.\n' },
    { native: 'e keyId= landed.\n', scheme: '[REDACTED] landed.\n', opaque: 'e keyId= landed.\n' },
    { native: 'ture keyI landed.\n', scheme: '[REDACTED] landed.\n', opaque: '[REDACTED] landed.\n' },
  ];
  for (const { native, scheme, opaque } of rows) {
    const pieces: Piece[] = [{ value: 0, text: 'out\n', start: true }, { value: 0, text: native, start: true }];
    assert.equal(reference(pieces, [value, 'keyId=xx'], { [value]: [{ at: 10, count: 8 }] }), `out\n${scheme}`, native);
    assert.equal(reference(pieces, [value]), `out\n${opaque}`, native);
    for (const [shown, keys, setup] of [[scheme, [], learned], [opaque, [value], {}]] as const) for (const exit of exits) {
      const result = await atCut(compatibility, [shellStart, identified('out\n'), shellFinal('out\n'), identified(native)], exit, true,
        keys, setup);
      const visible = result.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      assert.equal(visible, `out\n${shown}`, JSON.stringify({ native, declared: keys.length > 0, exit }));
    }
  }
});
