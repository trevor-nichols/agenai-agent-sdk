// ------------------------------------------------------------------------------------------------
//                credentialFit.test.ts - The one fitter's five postconditions, property-tested (D56, checklist 6)
// ------------------------------------------------------------------------------------------------
// Random fields (whitespace before values, short, long and nested values, values across the bound,
// diverging and pending prefixes, suffixes at the start, multibyte text, and text that literally holds the
// placeholder string) are settled whole and fitted at random bounds, trims and units. The settlement is
// checked against the reference oracle, placeholder spans included, and the fit against the five
// postconditions: a prefix of the settlement cut between units; within the bound; a canonical field
// without surrounding whitespace; placeholders whole; maximal. The same fields through displayText's
// roles reach the same fitter.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createClaudeCodeCredentialGuard, settleClaudeCodeValue } from '../src/node/credentials.js';
import { createClaudeCodeDisplayPolicy, displayText, withClaudeCodeDisplayPolicy } from '../src/node/displayText.js';
import { fitClaudeCodePublished, type ClaudeCodeTrim } from '../src/node/fit.js';
import { claudeCodeDeclaredSecret } from '../src/node/credentialVariables.js';
import { expectedFit, expectedUnits, expectedValue, type OracleUnit } from './support/credentialOracle.js';
import { CREDENTIAL, PLACEHOLDER } from './support/routes.js';

const SETS = [[CREDENTIAL, 'FAKE-PLANTED'], ['FAKE-8cq'], ['FAKE-0000-pw'], ['tok-FAKE-0000-16'], ['sk-FAKE-nested-key-0002', 'FAKE-nes']];

/** Deterministic: the same cases on every run and platform. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function field(next: () => number, values: readonly string[]): string {
  const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
  const value = pick(values);
  const pieces = [
    () => pick(['  ', ' ', '\n', '\t ']), () => pick(['plain', 'words here', 'x'.repeat(1 + Math.floor(next() * 30))]),
    () => pick(['é', '日本語', '😀', 'ﬁ']), () => PLACEHOLDER, () => `[REDACT`,
    () => value, () => value.slice(0, 1 + Math.floor(next() * (value.length - 1))),
    () => `${value.slice(0, 1 + Math.floor(next() * (value.length - 1)))}#`, () => value.slice(Math.floor(next() * value.length)),
  ];
  return Array.from({ length: 1 + Math.floor(next() * 7) }, () => pick(pieces)()).join('');
}

const measure = (text: string, unit: 'utf16' | 'utf8') => (unit === 'utf8' ? Buffer.byteLength(text, 'utf8') : text.length);
const joined = (units: readonly OracleUnit[]) => units.map((unit) => unit.text).join('');

test('the fitter\'s five postconditions hold for random fields, trims, units and bounds', () => {
  const next = random(20261121);
  let cases = 0;
  let cutInsideLiteral = 0;
  for (const values of SETS) {
    const guard = createClaudeCodeCredentialGuard(values.map(claudeCodeDeclaredSecret))!;
    for (let round = 0; round < 6_000; round += 1) {
      const raw = field(next, values);
      const units = expectedUnits(values, raw);
      const settled = settleClaudeCodeValue(raw, guard);
      // The settlement is the oracle's, its placeholder spans from the settlement itself.
      assert.equal(joined(units), expectedValue(values, raw), raw);
      assert.deepEqual(settled.flatMap((part) => (part.kind === 'placeholder' ? [{ text: part.text, placeholder: true }] : [...part.text].map((point) => ({ text: point, placeholder: false })))), units, raw);
      const trim = (['none', 'end', 'both'] as const)[Math.floor(next() * 3)]! as ClaudeCodeTrim;
      const unit = next() < 0.3 ? 'utf8' as const : 'utf16' as const;
      const maximum = Math.floor(next() * (measure(raw, unit) + 15));
      const { text } = fitClaudeCodePublished(settled, maximum, trim, unit).fitted;
      const label = JSON.stringify({ raw, maximum, trim, unit });
      // (1) and (4): a prefix of the settlement (after a canonical field's leading whitespace), cut between units.
      const blank = (entry: OracleUnit) => !entry.placeholder && entry.text.trim() === '';
      let from = 0;
      if (trim === 'both') while (from < units.length && blank(units[from]!)) from += 1;
      const prefixes = new Set<string>();
      for (let to = from, prefix = ''; to <= units.length; prefix += units[to]?.text ?? '', to += 1) prefixes.add(prefix);
      assert.ok(prefixes.has(text) || prefixes.has(text + text.slice(text.trimEnd().length)) || [...prefixes].some((prefix) => prefix.trimEnd() === text), label);
      // (2) within the bound.
      assert.ok(measure(text, unit) <= maximum, label);
      // (3) a canonical field has no surrounding whitespace; a composed one none trailing.
      if (trim === 'both') assert.equal(text, text.trim(), label);
      if (trim === 'end') assert.equal(text, text.trimEnd(), label);
      // (5) maximal: exactly the oracle's longest fitting prefix, so no unit that would fit is dropped.
      assert.equal(text, expectedFit(units, maximum, trim, unit), label);
      if (raw.includes(PLACEHOLDER) && text.length > 0 && !text.endsWith(PLACEHOLDER) && PLACEHOLDER.startsWith(text.slice(text.lastIndexOf('[')))) cutInsideLiteral += 1;
      cases += 1;
    }
  }
  assert.equal(cases, SETS.length * 6_000);
  assert.ok(cutInsideLiteral > 0, 'native text holding the placeholder string is cut like any text, never short');
});

test('native text that literally holds the placeholder string is ordinary text: cut between characters, never short', () => {
  const guard = createClaudeCodeCredentialGuard([claudeCodeDeclaredSecret('FAKE-8cq')])!;
  const settled = settleClaudeCodeValue(`abc${PLACEHOLDER}def FAKE-8cq`, guard);
  assert.equal(fitClaudeCodePublished(settled, 8).fitted.text, 'abc[REDA');
  assert.equal(fitClaudeCodePublished(settled, 25).fitted.text, `abc${PLACEHOLDER}def `);
  assert.equal(fitClaudeCodePublished(settled, 27).fitted.text, `abc${PLACEHOLDER}def ${PLACEHOLDER}`);
});

test('every canonical and free display role reaches the same fitter: random fields through displayText are the oracle\'s', () => {
  const next = random(11);
  for (const values of SETS) {
    const policy = createClaudeCodeDisplayPolicy(undefined, createClaudeCodeCredentialGuard(values.map(claudeCodeDeclaredSecret))!);
    for (let round = 0; round < 1_500; round += 1) {
      const raw = field(next, values);
      for (const [role, form] of [['elicitation.label', 'free'], ['label', 'trimmed'], ['configuration.label', 'trimmed']] as const) {
        const maximum = Math.floor(next() * (raw.length + 10));
        const shown = withClaudeCodeDisplayPolicy(policy, () => displayText(raw, role, maximum))?.text;
        assert.equal(shown, expectedFit(expectedUnits(values, raw), maximum, form === 'free' ? 'none' : 'both') || undefined, JSON.stringify({ raw, role, maximum }));
      }
    }
  }
});
