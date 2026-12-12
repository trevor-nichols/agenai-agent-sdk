// ------------------------------------------------------------------------------------------------
//                 d56Model.test.ts - Exhaustive cuts through the D56 text model
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createCursorCredentialGuard } from '../src/node/credentials.js';
import { createCursorTextView, cursorPublishedText, fitCursorText, projectCursorSpan, recheckCursorText, settleCursorFields } from '../src/node/textGuard.js';
import type { CursorProviderOptions } from '../src/node/index.js';
import { nativeCopy, partitions, profiles, profileServers, profileTokens, reference, referenceBounded, referenceFields, referenceUnits, referenceWithEvidence, variants, type D56Profile, type FieldPiece, type Piece } from './support/d56Oracle.js';

const guardOptions = (profile: D56Profile): CursorProviderOptions => profile.entry
  ? { mcpServers: profileServers(profile) } : { extraSecretValues: [...profile.candidates] };

function projected(pieces: readonly Piece[], options: CursorProviderOptions) {
  const guard = createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, options);
  const writers = new Map<number, ReturnType<typeof createCursorTextView<undefined>>>();
  const publicView = createCursorTextView<undefined>(guard.snapshot);
  const pending: Piece[] = [];
  let output = '';
  function advance(end: boolean) {
    while (pending.length) {
      const next = pending[0]!;
      const result = writers.get(next.value)!.take(next.text.length, end);
      if (!result.consumed) break;
      next.text = next.text.slice(result.consumed);
      if (!next.text) pending.shift();
      for (const part of result.parts) publicView.append(part.text, undefined, part.marks);
      output += publicView.take().parts.map((span) => projectCursorSpan(span).text).join('');
    }
    if (end) output += publicView.take(Infinity, true).parts.map((span) => projectCursorSpan(span).text).join('');
  }
  for (const piece of pieces) {
    let writer = writers.get(piece.value);
    if (!writer) writers.set(piece.value, writer = createCursorTextView(guard.snapshot, true));
    writer.append(piece.text, undefined);
    if (piece.text) pending.push({ ...piece });
    advance(false);
  }
  advance(true);
  assert.equal(pending.length, 0);
  return output;
}

test('D56 full-text oracle covers overlapping native and public replacement positions', (t) => {
  const profileCounts: number[] = [];
  for (const profile of profiles) {
    const head = profile.subject.slice(0, -2);
    const coverage = new Set<string>();
    let cases = 0;
    let planned = 0;
    for (const [layout, values] of partitions(head).entries()) {
      for (const [channel, text] of values.entries()) for (let split = 0; split <= text.length; split++) {
        for (const interleaved of [false, true]) for (const variant of variants) {
          const pieces = values.map((text, value) => (value === channel
            ? [{ value, text: text.slice(0, split) }, { value, text: text.slice(split) }]
            : [{ value, text }]));
          const input = (interleaved ? [...pieces.map((row) => row[0]!), ...pieces.flatMap((row) => row.slice(1))]
            : pieces.flat()).filter(({ text }) => text);
          const later = nativeCopy(head, profile.subject, variant);
          if (later !== undefined) input.push({ value: values.length - 1, text: later.slice(head.length) });
          planned += input.length + 1;
          for (let cut = 0; cut <= input.length; cut++) {
            const end = input.slice(0, cut);
            const context = JSON.stringify({ profile: profile.name, layout, channel, split, interleaved, variant, cut });
            assert.equal(projected(end, guardOptions(profile)), reference(end, profile.candidates, profileTokens(profile)), context);
            cases++;
          }
          coverage.add(JSON.stringify([values.length, interleaved, variant]));
        }
      }
    }
    assert.equal(cases, planned);
    assert.equal(coverage.size, 3 * 2 * variants.length);
    profileCounts.push(cases);
    t.diagnostic(`${profile.name}: ${cases} full-text and incremental comparisons`);
  }
  assert.deepEqual(profileCounts, [820, 6_586, 3_816, 10_436, 6_586, 10_436, 40_116]);
});

test('D56 full-text oracle resolves bounded standalone fields and separate final copies', () => {
  const covered = new Set<string>();
  const counts: number[] = [];
  for (const profile of profiles) {
    const secrets = [...profile.candidates];
    const tokens = profileTokens(profile);
    const credentials = { secrets, tokens: new Map(Object.entries(tokens)) };
    let count = 0;
    for (let cut = 0; cut <= profile.subject.length; cut++) {
      const head = profile.subject.slice(0, cut);
      const rawLabel = head + '!';
      for (let split = 0; split <= head.length; split++) for (const variant of variants) {
        const final = nativeCopy(head, profile.subject, variant);
        const pieces: FieldPiece[] = [
          { field: 'delta stream', value: 0, text: head.slice(0, split) },
          { field: 'delta stream', value: 0, text: head.slice(split) },
          { field: 'standalone field', value: 0, text: head },
          ...(final === undefined ? [] : [{ field: 'separate final field' as const, value: 0, text: final }]),
        ];
        const expected = referenceFields(pieces, secrets, tokens);
        const bound = 16 + head.length;
        const native = 'a'.repeat(16) + rawLabel;
        const bounded = fitCursorText(settleCursorFields(credentials, [native]), { limit: bound }).text;
        assert.equal(bounded, referenceBounded([native], secrets, { limit: bound }, tokens));
        const delta = projected(pieces.filter((piece) => piece.field === 'delta stream'), guardOptions(profile));
        const actual = new Map<FieldPiece['field'], string>([
          ['delta stream', delta], ['standalone field', settleCursorFields(credentials, [head]).text],
          ...(final === undefined ? [] : [['separate final field', settleCursorFields(credentials, [final]).text] as const]),
        ]);
        assert.deepEqual(actual, expected, JSON.stringify({ profile: profile.name, cut, split, variant }));
        for (const { field } of pieces) covered.add(JSON.stringify([profile.name, field, variant]));
        count++;
      }
    }
    counts.push(count);
  }
  assert.deepEqual(counts, [105, 225, 180, 275, 225, 275, 525]);
  assert.equal(covered.size, profiles.length * (variants.length * 3 - 1));
});

test('D56 counts only the token in a JSON-escaped value with padding on both sides', () => {
  const subject = '\tSignature t\t';
  const profile: D56Profile = {
    name: 'padded Authorization scheme', subject,
    candidates: [subject, '\\tSignature t\\t'],
    entry: { field: 'headers', name: 'Authorization', tokenRange: [11, 12] },
  };
  for (const [text, expected] of [
    ['\\t denotes a tab.', '\\t denotes a tab.'],
    ['note: \\tSignature ', 'note: \\tSignature '],
    ['note: \\tSignature t', 'note: [REDACTED]'],
  ] as const) {
    for (let split = 0; split <= text.length; split++) {
      const pieces = [{ value: 0, text: text.slice(0, split) }, { value: 0, text: text.slice(split) }];
      assert.equal(reference(pieces, profile.candidates, profileTokens(profile)), expected);
      assert.equal(projected(pieces, guardOptions(profile)), expected);
    }
  }
});

test('separate final evidence only adds masks to the stream view', () => {
  const full = 'secret_ABCDEFGHIJKLMNO';
  const values = { secrets: [full] };
  const prefix = 'Use the key';
  let cases = 0;
  for (let kept = 1; kept < full.length; kept++) {
    const head = prefix + full.slice(0, kept);
    const copies = [head + '!', prefix + full, 'Try the key' + full, prefix + ' ' + full,
      prefix + full.slice(0, -1), head + '! ' + full];
    for (const copy of copies) for (let split = 0; split <= head.length; split++) {
      const stream = createCursorTextView<undefined>(() => values);
      stream.append(head.slice(0, split), undefined);
      const first = stream.take().parts.map((span) => projectCursorSpan(span).text).join('');
      stream.append(head.slice(split), undefined);
      const second = stream.take().parts.map((span) => projectCursorSpan(span).text).join('');
      stream.addEvidence(copy);
      assert.equal(first + second + stream.take(Infinity, true).parts.map((span) => projectCursorSpan(span).text).join(''),
        referenceWithEvidence(head, copy, values.secrets), JSON.stringify({ head, copy, split }));
      cases++;
    }
  }
  assert.equal(cases, 2_898);
});


test('bounded settled fields preserve overlapping masks and literal text', () => {
  const secrets = ['ABCDEFGHIJKL', 'DEFG', 'Bearer abc123'];
  const samples = ['ABCDEFGHIJ', 'abc123', 'Bearer abc1', 'Aordinary'];
  let cases = 0;
  for (const value of samples) for (const edge of ['', ' ', '!']) {
    for (const label of ['', 'Label ']) for (const trim of [false, true]) {
      const raw = label + value + edge;
      for (let limit = 0; limit <= raw.length + 10; limit++) {
        assert.equal(fitCursorText(settleCursorFields({ secrets }, [raw]), { limit, trim }).text,
          referenceBounded([raw], secrets, { limit, trim }), JSON.stringify({ raw, limit, trim }));
        cases++;
      }
    }
  }
  assert.equal(cases, 1_136);
  assert.equal(fitCursorText(cursorPublishedText(' Inspect more'), { limit: 9, trim: true }).text, 'Inspect m');
});

test('published field fitting is bounded, canonical, atomic and maximal at every unit cut', () => {
  const secrets = ['S3k42X', 'password42', 'word', 'Bearer ab12CD!'];
  const fragments = ['[REDACTED]', 'S3k42X', 'passwor ordinary', 'password42', ' abc  ', '\t\u00a0',
    'word', 'Bearer ab12CD!', 'Bearer ab12', '🍏é', '🔍𐐀', 'z', '  '];
  let seed = 83_341;
  const pick = (count: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed % count;
  };
  let cases = 0;
  for (let sample = 0; sample < 256; sample++) {
    const values = Array.from({ length: 1 + sample % 3 }, () =>
      Array.from({ length: 1 + pick(8) }, () => fragments[pick(fragments.length)]).join(''));
    const published = settleCursorFields({ secrets }, values);
    const units = referenceUnits(values, secrets);
    assert.equal(published.text, units.join(''));
    for (const trim of [false, true]) {
      let previous = '';
      const candidates = ['', ...units.map((_, cut) => units.slice(0, cut + 1).join(''))]
        .map((value) => trim ? value.trim() : value);
      const whole = candidates.at(-1)!;
      for (let limit = 0; limit <= 64; limit++) {
        const byteLimit = limit + sample % 7;
        const actual = fitCursorText(published, { limit, byteLimit, trim }).text;
        assert(whole.startsWith(actual) && actual.startsWith(previous), 'prefix and monotonicity');
        assert(actual.length <= limit && Buffer.byteLength(actual) <= byteLimit, 'both bounds');
        if (trim) assert.equal(actual, actual.trim(), 'canonical whitespace');
        assert(candidates.includes(actual), 'cut between ordinary scalars or whole replacements');
        assert.equal(actual, candidates.findLast((value) => value.length <= limit && Buffer.byteLength(value) <= byteLimit), 'maximal prefix');
        previous = actual;
        cases++;
      }
    }
  }
  assert.equal(cases, 33_280);
  const literal = '[REDACTED]';
  const rendered = settleCursorFields({ secrets }, [literal + ' S3k42X']);
  assert.equal(fitCursorText(rendered, { limit: 6 }).text, '[REDAC');
  assert.equal(fitCursorText(rendered, { limit: 17, trim: true }).text, literal);
  assert.equal(fitCursorText(rendered, { limit: 21 }).text, literal + ' [REDACTED]');
});

test('literal markers stay native and fitted fields are rechecked only for whole values', () => {
  const secret = 'dev-[REDACTED]-token';
  const other = 'token-12345678';
  const values = { secrets: [secret, other] };
  const native = `See ${secret} for context.`;
  let cases = 0;
  for (let cut = 0; cut <= native.length; cut++) {
    const pieces = [{ text: native.slice(0, cut), value: 0 }, { text: native.slice(cut), value: 0 }];
    assert.equal(projected(pieces, { extraSecretValues: values.secrets }), reference(pieces, values.secrets));
    cases++;
  }
  assert.equal(cases, native.length + 1);
  assert.equal(settleCursorFields(values, [native]).text, 'See [REDACTED] for context.');

  const originallyPublic = settleCursorFields({ secrets: [] }, ['token-1234ordinary']);
  const fitted = fitCursorText(originallyPublic, { limit: 10 });
  assert.equal(recheckCursorText(values, fitted).text, 'token-1234');
  const suffix = fitCursorText(cursorPublishedText('12345678 public'), { limit: 8 });
  assert.equal(recheckCursorText(values, suffix).text, '12345678');
  const whole = fitCursorText(cursorPublishedText(secret + ' ordinary'), { limit: secret.length });
  assert.equal(recheckCursorText(values, whole).text, '[REDACTED]');
});
