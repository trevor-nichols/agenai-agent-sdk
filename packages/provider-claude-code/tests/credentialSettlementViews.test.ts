// ------------------------------------------------------------------------------------------------
//                credentialSettlementViews.test.ts - D56's two views of a native value against its oracle (checklist 6)
// ------------------------------------------------------------------------------------------------
// A native value in segments around provider text is one value; a diverging final copy is a field of its own; the cases a
// sibling provider got wrong; text held until both views resolve it; and scheme fragments counting only their token
// (tests/credentialSettlement.test.ts holds the exhaustive splits and rule (4)).

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeHeaderSecrets, claudeCodeOtelHeaderSecrets } from '../src/node/credentialVariables.js';
import { createClaudeCodeRedactor } from '../src/node/credentialText.js';
import { expectedStream, expectedValue } from './support/credentialOracle.js';
import { PLACEHOLDER } from './support/routes.js';
import { drive, SETS, type Step } from './support/settlementCases.js';

test('a native value in segments around provider text is one value: its own view reads the joined segments, at every split and cut', () => {
  for (const set of SETS) {
    const from = set.text.indexOf(set.target);
    for (let cut = from; cut <= set.text.length; cut += 1) {
      const text = set.text.slice(0, cut);
      for (let split = 0; split <= text.length; split += 1) {
        // A diff line's prefix and the provider newline that ends a line without its own: provider text between segments.
        const pieces = [['provider:0', '+'], ['value', text.slice(0, split)], ['provider:1', '\n+'], ['value', text.slice(split)], ['provider:2', '\n']] as const;
        const positions: number[] = [];
        let at = 0;
        const entries = pieces.map(([id, piece]) => {
          if (id === 'value') positions.push(...Array.from({ length: piece.length }, (_, index) => at + index));
          const entry = { id, at, text: piece };
          at += piece.length;
          return entry;
        });
        const native = pieces.map(([, piece]) => piece).join('');
        const expected = expectedStream(set.values, native, [{ text, positions }, ...entries.filter((entry) => entry.id !== 'value').map((entry) => ({ start: entry.at, text: entry.text }))]);
        const batched = createClaudeCodeRedactor(set.values).stream();
        assert.equal(batched.write(entries) + batched.end(...entries.map((entry) => entry.id)) + batched.settle(), expected, `${set.name}: ${JSON.stringify(entries)}`);
        const steps: Step[] = [...entries.map((entry) => ['push', entry.id, entry.at, entry.text] as const), ['settle']];
        assert.equal(drive(set.values, steps), expected, `${set.name} pushed: ${JSON.stringify(entries)}`);
      }
    }
  }
  // The P1-2 shape: a Write's content ends inside the key without a final newline; the provider newline follows it.
  const key = 'sk-FAKE-single-0001';
  const stream = createClaudeCodeRedactor([key]).stream();
  const content = `export KEY=${key.slice(0, 12)}`;
  assert.equal(stream.write([{ id: 'header', at: 0, text: '+' }, { id: 'content', at: 1, text: content }, { id: 'newline', at: 1 + content.length, text: '\n' }])
    + stream.end('header', 'content', 'newline') + stream.settle(), `+export KEY=${PLACEHOLDER}\n`);
});

test('a diverging final copy is a field of its own: one native value, ending where it ends', () => {
  for (const set of SETS) {
    const redactor = createClaudeCodeRedactor(set.values);
    for (let length = 0; length <= set.target.length; length += 1) {
      for (const copy of [`Revised: ${set.target.slice(0, length)}`, `Revised: ${set.target.slice(0, length)}# end`]) {
        assert.equal(redactor.redactValue(copy), expectedValue(set.values, copy), `${set.name}: ${copy}`);
      }
    }
  }
});

test('the cases a sibling provider got wrong: a final copy ending inside the value, a placeholder that resets a view, and abchunting', () => {
  const key = 'sk-FAKE-nested-key-0002';
  // The stream holds 5 characters; Claude's frame extends it to 15 of 23 and ends there: its own view replaces the run.
  assert.equal(drive([key], [['push', 'stream', 0, `Key: ${key.slice(0, 5)}`], ['push', 'frame', 0, `Key: ${key.slice(0, 15)}`],
    ['end', 'frame'], ['settle']]), `Key: ${PLACEHOLDER}`);
  // Two values overlapping in the text: the first one's placeholder never ends the second one's match.
  assert.equal(drive(['abcdef12', 'ef12gh34'], [['push', 'stream', 0, 'x abcdef12'], ['push', 'stream', 10, 'gh34 y'], ['settle']]), `x ${PLACEHOLDER} y`);
  // A whole key, then its own prefix still pending at the end: matched again from the native text.
  assert.equal(drive([key], [['push', 'stream', 0, `${key} ${key.slice(0, 12)}`], ['settle']]), `${PLACEHOLDER} ${PLACEHOLDER}`);
  // Adjacent, the replaced runs are one run: one placeholder, even when the second resolves later.
  assert.equal(drive([key], [['push', 'stream', 0, `${key}${key.slice(0, 12)}`], ['settle']]), PLACEHOLDER);
  // A value that ends inside half the key: its own view replaces the run, though the stream's next value diverges from it.
  assert.equal(drive([key], [['push', 'stdout', 0, `tail ${key.slice(0, 12)}`], ['end', 'stdout'], ['push', 'stderr', 17, '# rest'],
    ['end', 'stderr'], ['settle']]), `tail ${PLACEHOLDER}# rest`);
  // A later copy may add a replacement, never remove one: its diverging extension leaves the stream value's own pending run replaced.
  assert.equal(drive([key], [['push', 'stream', 0, `Key: ${key.slice(0, 15)}`], ['push', 'frame', 0, `Key: ${key.slice(0, 15)}# end`],
    ['end', 'frame'], ['end', 'stream'], ['settle']]), `Key: ${PLACEHOLDER}# end`);
  // A short value's prefix run inside ordinary words is followed by diverging text: ordinary, whatever its length.
  assert.equal(drive(['hunter2'], [['push', 'stream', 0, 'abchun'], ['push', 'stream', 6, 'ting'], ['settle']]), 'abchunting');
  assert.equal(createClaudeCodeRedactor(['hunter2']).redactValue('abchunting hunter2 abchunting'), `abchunting ${PLACEHOLDER} abchunting`);
  // A later copy adds a replacement only at the same position: one holding the value elsewhere proves nothing about the held run.
  assert.equal(drive(['sk-FAKE-single-0001'], [['push', 'stream', 0, 'Use the keys'], ['push', 'copy', 0, 'Use the key sk-FAKE-single-0001 now'],
    ['end', 'copy'], ['end', 'stream'], ['settle']]), 'Use the keys');
  // A prefix run that diverges is ordinary even past half the value; only a pending one is replaced.
  assert.equal(drive([key], [['push', 'stream', 0, `${key.slice(0, 20)}#`], ['settle']]), `${key.slice(0, 20)}#`);
  assert.equal(drive([key], [['push', 'stream', 0, key.slice(0, 12)], ['settle']]), PLACEHOLDER);
  assert.equal(drive([key], [['push', 'stream', 0, key.slice(0, 11)], ['settle']]), key.slice(0, 11));
});

test('text is held until both views resolve it: a value that ends inside a key holds while the stream may still complete it', () => {
  const key = 'sk-FAKE-single-0001';
  const stream = createClaudeCodeRedactor([key]).stream();
  assert.equal(stream.push('stdout', 0, `tail ${key.slice(0, 5)}`), 'tail ');
  assert.equal(stream.end('stdout'), '');
  assert.equal(stream.push('stderr', 10, `${key.slice(5)} rest`), `${PLACEHOLDER} rest`);
  assert.equal(stream.settle(), '');
});

test('scheme fragments count only the token they cover in a field and at every stream split', () => {
  const whole = 'Signature keyId=xx';
  const learned = claudeCodeHeaderSecrets('Authorization', whole);
  const rule = [{ text: whole, tokenStart: 10, tokenEnd: 18 }, 'keyId=xx'];
  const examples = [
    ['gnat landed.', 'gnat landed.'], ['ignature landed.', 'ignature landed.'], ['ure key lands', 'ure key lands'],
    ['ure keyI lands', PLACEHOLDER + ' lands'], ['Signature key', 'Signature key'], ['Signature keyI', PLACEHOLDER],
    [whole, PLACEHOLDER], ['eyId next', PLACEHOLDER + ' next'],
  ] as const;
  for (const [text, expected] of examples) {
    assert.equal(expectedValue(rule, text), expected);
    assert.equal(createClaudeCodeRedactor(learned).redactValue(text), expected);
    for (let split = 0; split <= text.length; split++) {
      assert.equal(drive(learned, [['push', 'part', 0, text.slice(0, split)], ['push', 'part', split, text.slice(split)], ['end', 'part'], ['settle']]), expected);
    }
  }
  const shortScheme = 'Bot abcdefgh';
  assert.equal(createClaudeCodeRedactor(claudeCodeHeaderSecrets('Authorization', shortScheme)).redactValue('ot abc landed.'), 'ot abc landed.');
  assert.equal(createClaudeCodeRedactor(claudeCodeHeaderSecrets('X-Api-Key', shortScheme)).redactValue('ot abc landed.'), PLACEHOLDER + ' landed.');
  const encoded = createClaudeCodeRedactor(claudeCodeOtelHeaderSecrets('Authorization=Signature%20keyId%3Dxx'));
  assert.equal(encoded.redactValue('ure%20keyI landed.'), 'ure%20keyI landed.');
  assert.equal(encoded.redactValue('ure%20keyId landed.'), PLACEHOLDER + ' landed.');
  // Identical bytes supplied as a raw credential retain their independent whole-value threshold.
  assert.equal(createClaudeCodeRedactor([whole]).redactValue('ignature landed.'), PLACEHOLDER + 'landed.');
  assert.equal(createClaudeCodeRedactor([...learned, whole]).redactValue('ignature landed.'), PLACEHOLDER + 'landed.');
});
