// ------------------------------------------------------------------------------------------------
//                credentialStreamOracle.test.ts - The stream module against D56's formal statement, over every split and cut
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeHeldStream, OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER, type OpenCodeHeldStream } from '../src/node/credentialStream.js';
import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { createOpenCodeDisplay } from '../src/node/displayText.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { fieldOracle, fieldSettlement, oracle } from './support/d56Oracle.js';
import { native, published, streamsOf } from './support/streamViews.js';

/** The instance's guard over `values`, declared, as every field the provider publishes is replaced through it. */
const guardOf = (values: readonly string[]) => createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({
  credentials: 'harness-login', env: {} }), values);

/** Each set of protected values, with native texts that hold their whole occurrences, pending runs and diverging runs. */
type CutFixture = Readonly<{ name: string; values: readonly string[]; texts: readonly string[];
  learned?: readonly string[]; schemeOf?: (value: string) => number | undefined }>;
const SETS: readonly CutFixture[] = [
  { name: 'a single value', values: ['sk-AbCd12'], texts: ['use sk-AbCd12 now', 'key sk-AbCd1', 'key sk-Ab', 'sk-AbCx ok sk-AbCd12', 'sk-AbCd12sk-AbCd12'] },
  { name: 'a value nested in the first half of another', values: ['sk-AbCd12xy', 'AbCd'],
    texts: ['x sk-AbCd12xy y', 'x sk-AbCd1', 'AbCd sk-AbC', 'sk-AbCdzz'] },
  { name: 'a short value inside ordinary words', values: ['hunter2'], texts: ['abchunting', 'the hunter2 hunts', 'go hunte', 'huntress'] },
  { name: 'a short value whose match diverges inside a longer hold', values: ['abchunter2zz', 'hunter2'],
    texts: ['abchunting', 'abchunter2', 'xabchunter2zzy'] },
  { name: 'a scheme token', values: ['Bearer tok3nVAL9'], learned: ['Bearer tok3nVAL9', 'tok3nVAL9'],
    schemeOf: (value) => value === 'Bearer tok3nVAL9' ? 7 : undefined,
    texts: ['auth Bearer tok3nVAL9.', 'auth Bearer tok3', 'auth Bearer tok3nV', 'Bearer x'] },
] as const;

/** Every way to cut `text` into one to three native values. */
function partitions(text: string): string[][] {
  const found: string[][] = [[text]];
  for (let first = 1; first < text.length; first += 1) {
    found.push([text.slice(0, first), text.slice(first)]);
    for (let second = first + 1; second < text.length; second += 1) found.push([text.slice(0, first), text.slice(first, second), text.slice(second)]);
  }
  return found;
}

/** `values` cut at `at`: the stream settles there, inside whatever value was arriving. */
function cut(values: readonly string[], at: number): string[] {
  const kept: string[] = [];
  let left = at;
  for (const value of values) {
    if (left <= 0) break;
    kept.push(value.slice(0, left));
    left -= value.length;
  }
  return kept;
}

for (const set of SETS) {
  test(`${set.name}: every split into one to three values, fed whole or a character at a time, cut at every position, publishes the reference`, () => {
    let cases = 0;
    for (const text of set.texts) {
      for (const values of partitions(text)) {
        for (let at = 0; at <= text.length; at += 1) {
          const kept = cut(values, at);
          const expected = oracle(kept, set.values);
          for (const chunking of ['whole', 'characters'] as const) {
            assert.equal(published(set.values, kept, chunking), expected, `${JSON.stringify(kept)} (${chunking})`);
            cases += 1;
          }
        }
      }
    }
    assert.ok(cases > 1_000, `${cases} cases`);
  });
}

for (const set of SETS) {
  test(`${set.name}: every field, each text cut at every position as a value of its own, is replaced as the reference replaces it`, () => {
    const guard = guardOf(set.values);
    let cases = 0;
    for (const text of set.texts) {
      for (let at = 1; at <= text.length; at += 1) {
        for (const value of [text.slice(0, at), `curl -H ${text.slice(0, at)}`]) {
          assert.equal(guard.redact(value), fieldOracle(value, set.learned ?? set.values, set.schemeOf), JSON.stringify(value));
          assert.equal(guard.contains(value), guard.redact(value) !== value);
          cases += 1;
        }
      }
    }
    assert.ok(cases > 50, `${cases} cases`);
  });

  test(`${set.name}: a rewritten copy in another field may add a replacement to the stream's pending run, never release one`, () => {
    for (const text of set.texts) {
      for (let at = 1; at <= text.length; at += 1) {
        const streamed = text.slice(0, at);
        for (const later of [text, `rewritten ${text}`, 'unrelated', `${streamed}x`]) {
          assert.equal(published(set.values, [streamed], 'whole', later), oracle([streamed], set.values, later), `${streamed} | ${later}`);
          const without = oracle([streamed], set.values);
          const placeholders = (shown: string) => shown.split(PLACEHOLDER).length;
          assert.ok(placeholders(oracle([streamed], set.values, later)) >= placeholders(without) || without === streamed);
        }
      }
    }
  });
}

/** The longest prefix of a settlement cut between units (a code point; a placeholder one) within `maximum`, as written. */
function cutBetweenUnits({ text, spans }: Readonly<{ text: string; spans: readonly (readonly [number, number])[] }>, maximum: number): string {
  let shown = '';
  for (let at = 0; at < text.length;) {
    const span = spans.find(([start]) => start === at);
    const unit = span ? text.slice(span[0], span[1]) : String.fromCodePoint(text.codePointAt(at)!);
    if (shown.length + unit.length > maximum) break;
    shown += unit;
    at += unit.length;
  }
  return shown.trim() ? shown : '';
}

for (const set of SETS) {
  test(`${set.name}: a bounded field is the reference's settlement of OpenCode's whole text, cut between units`, () => {
    const display = createOpenCodeDisplay(guardOf(set.values));
    let cases = 0;
    for (const text of set.texts) {
      const settled = fieldSettlement(text, set.learned ?? set.values, set.schemeOf);
      for (let maximum = 1; maximum <= text.length + 12; maximum += 1) {
        assert.equal(display.text(native(text), maximum, 'tool.title')?.text ?? '', cutBetweenUnits(settled, maximum), `${text} within ${maximum}`);
        cases += 1;
      }
    }
    assert.ok(cases > 40, `${cases} cases`);
  });
}

test('a run the native text diverges from is ordinary where a bound cuts it too, and a nested value inside it is still replaced', () => {
  const key = 'sk-0123456789abcdefghijklmnopqrs';
  const nested = key.slice(5, 12);
  const display = createOpenCodeDisplay(guardOf([key, nested]));
  // The whole text diverges after 25 characters of the key, so the run is ordinary; the nested value in it is replaced.
  const text = `ab ${key.slice(0, 25)}Z tail`;
  assert.equal(fieldOracle(text, [key, nested]), `ab ${key.slice(0, 5)}${PLACEHOLDER}${key.slice(12, 25)}Z tail`);
  assert.equal(display.text(native(text), 23, 'tool.title')?.text, `ab ${key.slice(0, 5)}${PLACEHOLDER}${key.slice(12, 17)}`);
  assert.equal(display.text(native(text), 17, 'tool.title')?.text, `ab ${key.slice(0, 5)}`);
});

test('a command summary ending in 31 of a 32-character key is replaced, and a field shorter than half stays as written', () => {
  const key = 'sk-0123456789abcdefghijklmnopqrs';
  assert.equal(key.length, 32);
  const guard = guardOf([key]);
  assert.equal(guard.redact(`curl -H ${key.slice(0, 31)}`), `curl -H ${PLACEHOLDER}`);
  assert.equal(guard.redact(`curl -H ${key.slice(0, 15)}`), `curl -H ${key.slice(0, 15)}`);
  assert.equal(guard.recheck(guard.published({ text: `curl -H ${key.slice(0, 31)}`, spans: [] })).text, `curl -H ${key.slice(0, 31)}`);
});

test('rule (4): a value that begins with a protected value\'s last half, as OpenCode\'s continuation of a cut response does, has it replaced', () => {
  const key = 'sk-0123456789abcdefghijklmnopqrs';
  // The continuation is its own item: its stream and its value begin with the key's last 20 characters.
  assert.equal(published([key], [`${key.slice(12)} and more`], 'characters'), `${PLACEHOLDER} and more`);
  assert.equal(oracle([`${key.slice(12)} and more`], [key]), `${PLACEHOLDER} and more`);
  // Review 43 B: a value that is all a run from inside the key, cut before its end, from half of it on (28 of 32 characters).
  assert.equal(published([key], [key.slice(2, 30)], 'characters'), PLACEHOLDER);
  assert.equal(oracle([key.slice(2, 30)], [key]), PLACEHOLDER);
  assert.equal(guardOf([key]).redact(key.slice(2, 30)), PLACEHOLDER);
  // Review 44 B: such a run, then other text in the same value, is replaced whatever follows it.
  for (const rest of ['\nnext line', ' and more']) {
    assert.equal(published([key], [`${key.slice(2, 30)}${rest}`], 'characters'), `${PLACEHOLDER}${rest}`);
    assert.equal(oracle([`${key.slice(2, 30)}${rest}`], [key]), `${PLACEHOLDER}${rest}`);
    assert.equal(guardOf([key]).redact(`${key.slice(2, 30)}${rest}`), `${PLACEHOLDER}${rest}`);
    assert.equal(published([key], [`${key.slice(2, 17)}${rest}`], 'whole'), `${key.slice(2, 17)}${rest}`);
  }
  assert.equal(published([key], [key.slice(2, 17)], 'whole'), key.slice(2, 17));
  // Review 44 B: so is such a run followed by other text in the same value, whatever follows it.
  for (const rest of ['\nnext line', ' and more']) {
    assert.equal(published([key], [`${key.slice(2, 30)}${rest}`], 'characters'), `${PLACEHOLDER}${rest}`);
    assert.equal(oracle([`${key.slice(2, 30)}${rest}`], [key]), `${PLACEHOLDER}${rest}`);
    assert.equal(guardOf([key]).redact(`${key.slice(2, 30)}${rest}`), `${PLACEHOLDER}${rest}`);
  }
  assert.equal(published([key], [`${key.slice(2, 17)}\nnext line`], 'characters'), `${key.slice(2, 17)}\nnext line`);
  // Under half of the key stays as written; so does the same text anywhere but a value's start.
  assert.equal(published([key], [`${key.slice(20)} and more`], 'whole'), `${key.slice(20)} and more`);
  assert.equal(published([key], ['go ', `x${key.slice(12)}`], 'whole'), `go x${key.slice(12)}`);
  // Every field is a value of its own.
  const guard = guardOf([key]);
  assert.equal(guard.redact(`${key.slice(12)} and more`), `${PLACEHOLDER} and more`);
  assert.equal(guard.recheck(guard.published({ text: `${key.slice(12)} and more`, spans: [] })).text, `${key.slice(12)} and more`);
  // A composed text's parts are values of their own (an edit's old string ending 30 characters into a 42-character value).
  const longer = `${key}0123456789`;
  const composed = guardOf([longer]);
  assert.equal(`${composed.redact(longer.slice(0, 30))}\n${composed.redact('new')}`, `${PLACEHOLDER}\nnew`);
  assert.equal(composed.redact(`${longer.slice(0, 30)}\nnew`), `${longer.slice(0, 30)}\nnew`);
});

test('a later copy proves a held run is a value\'s start only by holding the stream\'s text up to it, then the value, at the same position', () => {
  const values = ['sk-test-opencode-provider-key-0001'];
  // The copy holds the key elsewhere: ordinary text stays as written.
  assert.equal(published(values, ['Use the keys'], 'whole', `Use the key ${values[0]} now`), 'Use the keys');
  assert.equal(oracle(['Use the keys'], values, `Use the key ${values[0]} now`), 'Use the keys');
  assert.equal(published(values, ['Note: sk-'], 'whole', `Rewritten: ${values[0]}`), 'Note: sk-');
  // The copy holds the stream's text up to the run, then the whole key there: the run is the key's start.
  assert.equal(published(values, ['Note: sk-te'], 'whole', `Note: ${values[0]} rest`), `Note: ${PLACEHOLDER}`);
  assert.equal(oracle(['Note: sk-te'], values, `Note: ${values[0]} rest`), `Note: ${PLACEHOLDER}`);
});

test('the cases earlier implementations got wrong', () => {
  const key = 'sk-0123456789abcdefghijklmnopqrstu';
  assert.equal(key.length, 34);
  // A final copy ending inside the value, 31 of its 32 characters after `x `.
  const long = key.slice(0, 32);
  assert.equal(published([long], ['x ', long.slice(0, 20), long.slice(20, 31)], 'whole'), `x ${PLACEHOLDER}`);
  // A placeholder never resets the stream's view: the third value completes the value the first two began.
  assert.equal(published([key], [`a ${key.slice(0, 20)}`, key.slice(20, 27), `${key.slice(27)} b`], 'whole'), `a ${PLACEHOLDER} b`);
  // A rewritten closing copy in another field never supplies the text that releases the stream's pending run.
  const longer = `${key}xxxxxxxx`;
  assert.equal(longer.length, 42);
  assert.equal(published([longer], [`a ${longer.slice(0, 41)}`], 'whole', `a ${longer.slice(0, 41)}z`), `a ${PLACEHOLDER}`);
  // A short value whose match diverges inside a longer hold stays literal.
  assert.equal(published(['abchunter2zz', 'hunter2'], ['abchunting'], 'characters'), 'abchunting');
  assert.equal(oracle(['abchunting'], ['abchunter2zz', 'hunter2']), 'abchunting');
});

/** What a field mirroring the last of `texts` shows, whole: what the stream published, or its rendering of the last text. */
function mirrored(streams: ReturnType<typeof streamsOf>, stream: OpenCodeHeldStream, texts: readonly string[]): string {
  const view = streams.mirror(stream, texts);
  return ('published' in view ? view.published : view.render(texts.at(-1) ?? '')).text;
}

test('a mirrored value shows what the stream published for it, and until then what it would publish were it to settle', () => {
  const streams = streamsOf(() => ['sk-AbCd12']);
  const stream = createOpenCodeHeldStream();
  assert.equal(streams.value(stream, 'agent sk-A', true), 'agent ');
  assert.equal(mirrored(streams, stream, ['agent sk-A']), 'agent sk-A');
  assert.equal(mirrored(streams, stream, ['agent sk-A', 'bCd12 plan']), `${PLACEHOLDER} plan`);
  assert.equal(streams.value(stream, 'bCd12 plan', true), `${PLACEHOLDER} plan`);
  assert.equal(mirrored(streams, stream, ['agent sk-A']), `agent ${PLACEHOLDER}`);
  assert.equal(mirrored(streams, stream, ['agent sk-A', 'bCd12 plan']), `${PLACEHOLDER} plan`);
});

test('a value learned after its beginning was published still has its rest replaced', () => {
  const learned: string[] = [];
  const streams = streamsOf(() => learned);
  const stream = createOpenCodeHeldStream();
  let shown = streams.hold(stream, 'Upstream said: sk-AbC');
  learned.push('sk-AbCd12');
  shown += streams.hold(stream, 'd12 (401)') + streams.settle(stream) + streams.end(stream);
  assert.equal(shown, `Upstream said: sk-AbC${PLACEHOLDER} (401)`);
});

test('a mirrored value already on the stream, before it settles', () => {
  const streams = streamsOf(() => ['sk-AbCd12']);
  const stream = createOpenCodeHeldStream();
  assert.equal(streams.value(stream, 'agent sk-Ab', true), 'agent ');
  assert.equal(mirrored(streams, stream, ['agent sk-Ab', 'Cd12 plan']), `${PLACEHOLDER} plan`);
  assert.equal(streams.value(stream, 'Cd12 plan', true), `${PLACEHOLDER} plan`);
  assert.equal(mirrored(streams, stream, ['agent sk-Ab']), `agent ${PLACEHOLDER}`);
  assert.equal(mirrored(streams, stream, ['agent sk-Ab', 'Cd12 plan']), `${PLACEHOLDER} plan`);
});

test('a field mirroring a value a run continues into, still pending at its end, shows what the stream would replace were it to settle', () => {
  const streams = streamsOf(() => ['sk-AbCd12']);
  assert.equal(mirrored(streams, createOpenCodeHeldStream(), ['agent sk-A', 'bCd1']), PLACEHOLDER);
  assert.equal(oracle(['agent sk-A', 'bCd1'], ['sk-AbCd12']), `agent ${PLACEHOLDER}`);
});

test('a field takes OpenCode\'s text as it was decoded, to settle it whole: text already replaced does not compile there', () => {
  const key = 'sk-0123456789abcdefghijklmnopqrs';
  const display = createOpenCodeDisplay(guardOf([key]));
  const _replaced = display.credentials.redact(`ab ${key} tail`);
  type RawInput = Parameters<typeof display.text | typeof display.credentials.fit>[0];
  void (false satisfies ([typeof _replaced] extends [RawInput] ? true : false));
  assert.equal(display.text(native(`ab ${key} tail`), 13, 'tool.title')?.text, `ab ${PLACEHOLDER}`);
  assert.equal(display.text(native(`ab ${key} tail`), 12, 'tool.title')?.text, 'ab ');
});

test('a bound never splits a surrogate pair or a placeholder, and never exceeds the bound', () => {
  const display = createOpenCodeDisplay(guardOf(['L7tv0x']));
  for (const text of [`${'o'.repeat(140)}L7t😀abc`, `L7tv0x ${'o'.repeat(1_985)}L7t😀`]) {
    const value = native(text);
    assert.ok(typeof value === 'string');
    for (let maximum = text.length - 12; maximum <= text.length + 12; maximum += 1) {
      const fitted = display.credentials.fit(value, maximum).text;
      const shown = display.text(value, maximum, 'tool.title')?.text ?? '';
      assert.ok(fitted.length <= maximum, `fit within ${maximum}: ${fitted.length}`);
      assert.ok(shown.length <= maximum, `field within ${maximum}: ${shown.length}`);
      for (const result of [fitted, shown]) {
        assert.ok(!/\[(?:R(?:E(?:D(?:A(?:C(?:T(?:E(?:D)?)?)?)?)?)?)?)?$/u.test(result), `…${result.slice(-12)} ends in part of a placeholder`);
      }
    }
  }
});
