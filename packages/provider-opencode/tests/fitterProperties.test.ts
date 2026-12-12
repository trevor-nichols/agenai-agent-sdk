// ------------------------------------------------------------------------------------------------
//                fitterProperties.test.ts - The one fitter's postconditions over random fields (checklist item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { joinOpenCodeSettled, openCodeUnsettled } from '../src/node/credentialStream.js';
import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { createOpenCodeDisplay } from '../src/node/displayText.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { decodeOpenCodeNative } from '../src/node/raw.js';
import { fieldSettlement } from './support/d56Oracle.js';

type Form = 'verbatim' | 'canonical' | 'single_line';
type Settled = Readonly<{ text: string; spans: readonly (readonly [number, number])[] }>;
const FIELDS: Readonly<Record<Form, string>> = { verbatim: 'tool.title', canonical: 'collaboration.title', single_line: 'authentication.account' };
const PLACEHOLDER = '[REDACTED]';

/** A seeded generator, so every run draws the same fields and a failure names the seed that reproduces it. */
function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const integer = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  return { next, integer, pick: <T>(items: readonly T[]): T => items[integer(0, items.length - 1)]! };
}

/** The placeholder's own characters among them, so a value can overlap OpenCode's literal `[REDACTED]`. */
const ALPHABET = 'bfghjkmnpqsuvwxyzBFGHJKLMNPQSUVWXYZ23456789REDACT[]';
const FILLER = ['o', 'oo', 'word', 'é', '日本', '😀', 'x😀y', '-'];
const SPACES = [' ', '  ', '\n', '\t', '   ', '\u0001'];

/** Credential values: short, long and nested, and some holding whitespace. */
function valuesOf(draw: ReturnType<typeof random>): string[] {
  const token = (length: number) => Array.from({ length }, () => draw.pick([...ALPHABET])).join('');
  const values = [token(draw.integer(4, 8))];
  if (draw.next() < 0.5) values.push(token(draw.integer(20, 80)));
  if (draw.next() < 0.3) values.push(`${token(2)}${values[0]}${token(3)}`);
  if (draw.next() < 0.15) values.push(`${token(draw.integer(3, 30))} ${token(draw.integer(3, 30))}`);
  if (draw.next() < 0.2) values.push(draw.next() < 0.5 ? `${token(draw.integer(4, 10))}[` : `]${token(draw.integer(4, 10))}`);
  return values;
}

/**
 * A native value around the credentials: whole ones, pending and diverging runs, a suffix at the start, whitespace
 * before values, multibyte text and surrogate pairs, and OpenCode's own literal `[REDACTED]`.
 */
function textOf(draw: ReturnType<typeof random>, values: readonly string[], long: boolean): string {
  let text = draw.next() < 0.3 ? draw.pick(SPACES) : '';
  const pieces = long ? draw.integer(40, 120) : draw.integer(2, 14);
  for (let index = 0; index < pieces; index += 1) {
    const value = draw.pick(values);
    const roll = draw.next();
    if (roll < 0.22) text += draw.pick(FILLER).repeat(draw.integer(1, 30));
    else if (roll < 0.36) text += draw.pick(SPACES).repeat(long && draw.next() < 0.2 ? draw.integer(20, 400) : 1);
    else if (roll < 0.5) text += value;
    else if (roll < 0.64) text += `${value.slice(0, draw.integer(1, value.length - 1))}${draw.next() < 0.4 ? draw.pick(SPACES) : ''}`;
    else if (roll < 0.74) text += `${value.slice(0, draw.integer(1, value.length - 1))}Q`;
    else if (roll < 0.8 && index === 0) text += value.slice(draw.integer(1, value.length - 1));
    else if (roll < 0.87) text += `${draw.pick(SPACES)}${value}`;
    else if (roll < 0.93) text += PLACEHOLDER;
    else text += '😀'.repeat(draw.integer(1, 4));
  }
  return text;
}

type Unit = Readonly<{ text: string; blank: boolean }>;

/** The settlement's units in a field's form: a code point each, a placeholder one, a single-line field's control run one space. */
function unitsOf({ text, spans }: Settled, form: Form): Unit[] {
  const units: (Unit & { control: boolean })[] = [];
  for (let at = 0; at < text.length;) {
    const span = spans.find(([start]) => start === at);
    if (span) {
      units.push({ text: text.slice(span[0], span[1]), blank: false, control: false });
      at = span[1];
      continue;
    }
    const character = String.fromCodePoint(text.codePointAt(at)!);
    at += character.length;
    const control = form === 'single_line' && /\p{Cc}/u.test(character);
    if (control && units.at(-1)?.control) continue;
    units.push({ text: control ? ' ' : character, blank: control || /\s/u.test(character), control });
  }
  const start = form === 'verbatim' ? 0 : units.findIndex((unit) => !unit.blank);
  return start < 0 ? [] : units.slice(start);
}

/** Every cut between units, in the field's form: each prefix, trailing whitespace dropped unless the field keeps it. */
function cuts(settled: Settled, form: Form): string[] {
  let [prefix, kept] = ['', 0];
  return unitsOf(settled, form).map((unit) => {
    prefix += unit.text;
    if (!unit.blank) kept = prefix.length;
    return form === 'verbatim' ? prefix : prefix.slice(0, kept);
  });
}

/** The reference: the longest cut within the bound, by trying every one; blank (whitespace only) is none. */
function reference(settled: Settled, maximum: number, form: Form): string | undefined {
  const fitting = cuts(settled, form).filter((cut) => cut.length <= maximum);
  const longest = fitting.reduce((best, cut) => (cut.length >= best.length ? cut : best), '');
  return longest.trim() ? longest : undefined;
}

/** Postconditions 1 to 4 on their own; 5, maximality, is the reference. */
function problems(shown: string | undefined, settled: Settled, maximum: number, form: Form): string[] {
  if (shown === undefined) return [];
  return [
    ...(cuts(settled, form).includes(shown) ? [] : ['not a cut between units of the whole settlement (a placeholder split, or more than D56 allows)']),
    ...(shown.length > maximum ? [`${shown.length} over ${maximum}`] : []),
    ...(form !== 'verbatim' && shown !== shown.trim() ? ['surrounding whitespace'] : []),
  ];
}

const native = (text: string) => decodeOpenCodeNative(JSON.stringify(text));

const RUNS = [
  { name: 'run 1', seed: 11, fields: 1_500, long: false },
  { name: 'run 2', seed: 2026, fields: 1_500, long: false },
  { name: 'long fields', seed: 480, fields: 240, long: true },
] as const;

for (const { name, seed, fields, long } of RUNS) {
  test(`${name}: over ${fields} random fields, every bounded field is the longest cut between units of its whole D56 settlement that `
    + 'fits, in its form, with every placeholder whole', { timeout: 300_000 }, () => {
    const draw = random(seed);
    const failures: string[] = [];
    const counts = { fields: 0, cut: 0, literal: 0, multibyteAtCut: 0, composed: 0 };
    for (let index = 0; index < fields; index += 1) {
      const values = valuesOf(draw);
      const text = textOf(draw, values, long);
      const form = draw.pick(['verbatim', 'canonical', 'single_line'] as const);
      const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), values);
      const display = createOpenCodeDisplay(guard);
      const settled = fieldSettlement(text, values);
      // Half the bounds fall exactly at (or one off) a cut's length, where maximality is decided.
      const lengths = cuts(settled, form).map((cut) => cut.length);
      const maximum = Math.max(1, draw.next() < 0.5 && lengths.length ? draw.pick(lengths) + draw.integer(-1, 1)
        : long ? draw.integer(1, 600) : draw.next() < 0.7 ? text.length - draw.integer(0, 24) : draw.integer(1, text.length + 4));
      const raw = native(text);
      assert.ok(typeof raw === 'string');
      const where = `field ${index} of seed ${seed} (${form}, bound ${maximum}, values ${JSON.stringify(values)}): ${JSON.stringify(text)}`;
      const expected = reference(settled, maximum, form);
      // A native field, a fit, and a derived field cut from what a stream published (the same settlement).
      const outputs = {
        'display.text': display.text(raw, maximum, FIELDS[form])?.text,
        'credentials.fit': guard.fit(raw, maximum, form).text || undefined,
        'display.derived': display.derived(settled, maximum, FIELDS[form])?.text,
      };
      for (const [via, output] of Object.entries(outputs)) {
        if (output !== expected) failures.push(`${via} not the longest fitting cut: ${JSON.stringify(output)} where ${JSON.stringify(expected)}, ${where}`);
        for (const problem of problems(output, settled, maximum, form)) failures.push(`${via}: ${problem}, ${where}`);
      }
      // A composed field: each native part settled whole, joined with the provider's words, then fitted.
      if (draw.next() < 0.3) {
        const other = textOf(draw, values, false);
        const joined = joinOpenCodeSettled([fieldSettlement(text, values), openCodeUnsettled(' — '), fieldSettlement(other, values)]);
        const composed = display.bounded(joinOpenCodeSettled([guard.settleValue(text), openCodeUnsettled(' — '), guard.settleValue(other)]),
          maximum, FIELDS[form])?.text;
        const composedExpected = reference(joined, maximum, form);
        if (composed !== composedExpected) failures.push(`display.bounded not the longest fitting cut: ${JSON.stringify(composed)} where ${JSON.stringify(composedExpected)}, ${where} — ${JSON.stringify(other)}`);
        counts.composed += 1;
      }
      counts.fields += 1;
      if (settled.text.length > maximum) counts.cut += 1;
      if (text.includes(PLACEHOLDER)) counts.literal += 1;
      if (/[\uD800-\uDFFF]/u.test(settled.text.slice(Math.max(0, maximum - 2), maximum + 2))) counts.multibyteAtCut += 1;
    }
    assert.deepEqual(failures.slice(0, 8), [], `${failures.length} failures`);
    // The draw covers what the postconditions are about: cut fields, OpenCode's literal placeholder, pairs at the bound.
    assert.ok(counts.cut > fields / 3 && counts.literal > fields / 10 && counts.multibyteAtCut > fields / 30 && counts.composed > fields / 5,
      JSON.stringify(counts));
  });
}

/** Fields built to sit on each postcondition's edge, every bound around them tried in every form. */
const EDGES = [
  { name: 'a diverged run of half a credential where the bound falls', values: ['L7tv0x'], text: `${'o'.repeat(192)}L7tv0Q${'o'.repeat(194)}` },
  { name: 'a whole short credential whose placeholder is longer than it', values: ['L7tv0x'], text: `${'o'.repeat(191)}L7tv0x${'o'.repeat(20)}` },
  { name: 'OpenCode\'s own literal placeholder at the bound', values: ['L7tv0x'], text: `${'o'.repeat(195)}${PLACEHOLDER}${'o'.repeat(20)}` },
  { name: 'a bracket-edged credential beside OpenCode\'s own literal placeholder', values: ['Xk8#mQ2v9w['], text: `Login Xk8#mQ2v9w${PLACEHOLDER} done` },
  { name: 'leading whitespace and no credential', values: [], text: `   ${'m'.repeat(200)}` },
  { name: 'surrogate pairs across the bound', values: ['😀x😀'], text: `${'a'.repeat(10)}${'😀'.repeat(5)}😀x😀${'😀'.repeat(3)}` },
] as const;

for (const edge of EDGES) {
  test(`${edge.name}: every bound gives the longest cut between units of the whole settlement`, () => {
    const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), edge.values);
    const display = createOpenCodeDisplay(guard);
    const raw = native(edge.text);
    assert.ok(typeof raw === 'string');
    const settled = fieldSettlement(edge.text, edge.values);
    const failures: string[] = [];
    for (const form of ['verbatim', 'canonical', 'single_line'] as const) {
      for (let maximum = 1; maximum <= edge.text.length + 2; maximum += 1) {
        const expected = reference(settled, maximum, form);
        const outputs = { 'display.text': display.text(raw, maximum, FIELDS[form])?.text, 'credentials.fit': guard.fit(raw, maximum, form).text || undefined };
        for (const [via, output] of Object.entries(outputs)) {
          if (output !== expected) failures.push(`${via} ${form} within ${maximum}: ${JSON.stringify(output)} where ${JSON.stringify(expected)}`);
        }
      }
    }
    assert.deepEqual(failures.slice(0, 6), [], `${failures.length} failures`);
  });
}
