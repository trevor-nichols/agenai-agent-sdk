// ------------------------------------------------------------------------------------------------
//                credentialSettlement.test.ts - D56's formal statement against its reference oracle (checklist 6)
// ------------------------------------------------------------------------------------------------
// The one D56 module (src/node/credentialText.ts), driven as the mappers drive it, against the oracle
// computed from the full native text, over exhaustive splits. Crossed: protected-value sets (a single
// key, a key with a value nested in its first half, a short value among ordinary words, a scheme token);
// one to three native values per stream, each in chunks and ended before or after the final copy; final
// copies (none, extending, extending to an end inside the value, completing; diverging copies are a
// field of their own); every cut. Each case has an ordinary twin the module leaves untouched.
// A native value in segments, diverging final copies, the cases a sibling provider got wrong, held text and scheme fragments
// are in tests/credentialSettlementViews.test.ts.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeCodeRedactor } from '../src/node/credentialText.js';
import { expectedStream, expectedValue } from './support/credentialOracle.js';
import { PLACEHOLDER } from './support/routes.js';
import { cases, diverging, drive, SETS, type Step } from './support/settlementCases.js';

test('every split, value count, chunking, final copy (in the stream or a field of its own) and cut publishes exactly what the oracle computes', () => {
  let count = 0;
  for (const set of SETS) {
    const from = set.text.indexOf(set.target);
    const ordinary = set.text.replace(set.target, set.twin);
    for (const entry of [...cases(set.text, from, from + set.target.length), ...diverging(set.text, from, set.target)]) {
      assert.equal(drive(set.values, entry.steps), expectedStream(set.values, entry.native, entry.values), `${set.name}: ${JSON.stringify(entry.steps)}`);
      if (entry.copy !== undefined) {
        // The same copy published in a field of its own: the stream's view never sees it, and the copy is one native value.
        const alone = entry.steps.filter((step) => step[0] === 'settle' || step[1] !== 'copy');
        assert.equal(drive(set.values, alone), expectedStream(set.values, entry.streamed, entry.values.slice(0, -1)), `${set.name} without its copy`);
        assert.equal(createClaudeCodeRedactor(set.values).redactValue(entry.copy), expectedValue(set.values, entry.copy), `${set.name} copy field`);
      }
      count += 1;
    }
    for (const entry of cases(ordinary, from, from + set.twin.length)) {
      // A twin sharing a long suffix with the value is replaced from a value that starts inside that suffix (rule 4), and only there.
      const expected = expectedStream(set.values, entry.native, entry.values);
      assert.equal(drive(set.values, entry.steps), expected, `${set.name} twin: ${JSON.stringify(entry.steps)}`);
      if (entry.values.every((value) => (value.start ?? 0) <= from || (value.start ?? 0) >= from + set.twin.length)) assert.equal(expected, entry.native);
    }
  }
  assert.ok(count > 50_000, `${count} cases`);
});

test('rule (4): a value that starts inside a key, at every point, in every chunking, after an ordinary value or alone', () => {
  for (const set of SETS) {
    for (let at = 0; at <= set.target.length; at += 1) {
      for (const tail of ['', ' (rest)', '#']) {
        const text = `${set.target.slice(at)}${tail}`;
        for (const lead of ['', 'Earlier: ']) {
          for (let chunk = 1; chunk <= text.length; chunk += 1) {
            const steps: Step[] = lead ? [['push', 'earlier', 0, lead], ['end', 'earlier']] : [];
            for (let from = 0; from < text.length; from += chunk) steps.push(['push', 'next', lead.length + from, text.slice(from, from + chunk)]);
            steps.push(['end', 'next'], ['settle']);
            const values = [...(lead ? [{ start: 0, text: lead }] : []), { start: lead.length, text }];
            assert.equal(drive(set.values, steps), expectedStream(set.values, `${lead}${text}`, values), `${set.name}: ${JSON.stringify(steps)}`);
          }
        }
        assert.equal(createClaudeCodeRedactor(set.values).redactValue(text), expectedValue(set.values, text), `${set.name} field: ${text}`);
      }
    }
  }
  // A value that starts inside a key and is cut before the key ends, at every start, length and chunking.
  for (const set of SETS) {
    for (let at = 1; at < set.target.length - 1; at += 1) {
      for (let end = at + 1; end < set.target.length; end += 1) {
        const text = set.target.slice(at, end);
        for (const chunk of [1, Math.ceil(text.length / 2), text.length]) {
          const steps: Step[] = [];
          for (let from = 0; from < text.length; from += chunk) steps.push(['push', 'next', from, text.slice(from, from + chunk)]);
          steps.push(['end', 'next'], ['settle']);
          assert.equal(drive(set.values, steps), expectedValue(set.values, text), `${set.name} cut inside: ${JSON.stringify(steps)}`);
        }
        assert.equal(createClaudeCodeRedactor(set.values).redactValue(text), expectedValue(set.values, text), `${set.name} cut inside field: ${text}`);
      }
    }
  }
  // Cursor's case: 28 of a 32-character key, from inside it to before its end, is replaced; under half is ordinary.
  const long = 'sk-FAKE-thirty-two-characters-01';
  assert.equal(long.length, 32);
  assert.equal(drive([long], [['push', 'next', 0, long.slice(2, 30)], ['end', 'next'], ['settle']]), PLACEHOLDER);
  assert.equal(createClaudeCodeRedactor([long]).redactValue(long.slice(2, 30)), PLACEHOLDER);
  assert.equal(drive([long], [['push', 'next', 0, long.slice(2, 17)], ['end', 'next'], ['settle']]), long.slice(2, 17));
  for (let length = 1; length <= 28; length += 1) {
    const run = long.slice(2, 2 + length);
    const text = run + '# ordinary';
    const expected = (length >= 16 ? PLACEHOLDER : run) + '# ordinary';
    assert.equal(expectedValue([long], text), expected);
    assert.equal(createClaudeCodeRedactor([long]).redactValue(text), expected);
    for (let split = 0; split <= text.length; split += 1) {
      assert.equal(drive([long], [['push', 'next', 0, text.slice(0, split)], ['push', 'next', split, text.slice(split)], ['settle']]), expected);
    }
  }
  // In the concatenation the same run is ordinary: rule (4) is each native value's own view.
  assert.equal(drive([long], [['push', 'stream', 0, `x ${long.slice(2, 30)}`], ['settle']]), `x ${long.slice(2, 30)}`);
  const key = 'sk-FAKE-single-0001';
  // Half of 19 characters: a 10-character suffix at a value's start is replaced, a 9-character one is ordinary.
  assert.equal(drive([key], [['push', 'next', 0, `${key.slice(9)} ok`], ['settle']]), `${PLACEHOLDER} ok`);
  assert.equal(drive([key], [['push', 'next', 0, `${key.slice(10)} ok`], ['settle']]), `${key.slice(10)} ok`);
  // In the concatenation the same run is ordinary: rule (4) is each native value's own view.
  assert.equal(drive([key], [['push', 'stream', 0, `x ${key.slice(9)} ok`], ['settle']]), `x ${key.slice(9)} ok`);
  // A value's start holds while it may still become such a run, and resolves as soon as it diverges or completes.
  const stream = createClaudeCodeRedactor([key]).stream();
  assert.equal(stream.push('next', 0, key.slice(9, 12)), '');
  assert.equal(stream.push('next', 3, key.slice(12)), PLACEHOLDER);
  assert.equal(stream.push('next', 10, ' ok'), ' ok');
  const diverging = createClaudeCodeRedactor([key]).stream();
  assert.equal(diverging.push('next', 0, key.slice(9, 12)), '');
  assert.equal(diverging.push('next', 3, '# ordinary'), `${key.slice(9, 12)}# ordinary`);
});

