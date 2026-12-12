import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { boundCodexText, codexGuardedValue, codexPublishedText, createCodexDisplay, retainCodexNativeText, withCodexDisplay } from '../src/node/displayText.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { d56Fit } from './support/d56Reference.js';

const MASK = '[REDACTED]';

test('display bounds retain the maximal prefix of the settled value', () => {
  const families = [
    ['tv0000'], ['abcdefghijklmnopqrstuvwxyz012345'],
    ['abcdefghijklmnopqrstuvwxyz012345', 'efghijkl', 'abc'], ['w漢🙂cred', '🙂c'],
  ] as const;
  let state = 0x7099e5;
  const pick = (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 10) % n;
  };
  let cases = 0;
  for (const values of families) withCodexDisplay(createCodexDisplay(undefined, createCodexCredentialSet({ extraSecretValues: values })), () => {
    for (let index = 0; index < 300; index++) {
      const key = values[0];
      const before = ['w', '漢', '🙂', 'a漢🙂'][pick(4)]!.repeat(pick(16) + 1);
      const ending = pick(6) === 0 ? MASK : [...key].slice(0, pick([...key].length) + 1).join('');
      const suffix = ['', 'Z tail', '\u2003', 'Z漢🙂  '][pick(4)]!;
      const text = [' ', '\t', ''][pick(3)]! + before + [' ', '  ', '\t', ''][pick(4)]! + ending + suffix;
      const source = codexGuardedValue(text);
      const limit = Math.max(1, before.length + pick(30) - 9);
      for (const canonical of [false, true]) {
        const result = boundCodexText(source, { maxLength: limit, canonical })?.text;
        assert.equal(result, d56Fit(text, limit, canonical, values), JSON.stringify({ text, limit, canonical, values }));
        if (result !== undefined) {
          assert.ok(result.length <= limit);
          assert.ok(!canonical || result === result.trim());
          assert.doesNotMatch(result, /[\uD800-\uDFFF]/u);
        }
        cases++;
      }
    }
  });
  assert.equal(cases, 2_400);
});

test('a retained field applies the display policy once and settles a late key on its cached wording', () => {
  for (const mode of ['unchanged', 'rewrite', 'hide'] as const) {
    const calls: string[] = [];
    const secret = 'tv0000';
    const credentials = createCodexCredentialSet({ env: { LATE_KEY: secret } });
    const display = createCodexDisplay((text) => {
      calls.push(text);
      return mode === 'hide' ? undefined : mode === 'rewrite' ? `Edited ${text}` : text;
    }, credentials);
    const raw = `Worker ${secret}`;
    const read = withCodexDisplay(display, () => retainCodexNativeText(raw, { maxLength: 200, role: 'title', canonical: true }))!;
    const lead = mode === 'rewrite' ? 'Edited Worker ' : 'Worker ';
    assert.equal(read(), mode === 'hide' ? MASK : lead + secret);
    credentials.learnConfiguration({ config: { features: { network_proxy: { credentials: { late: { env: ['LATE_KEY'] } } } } } });
    assert.equal(read(), mode === 'hide' ? MASK : lead + MASK);
    assert.equal(read(), mode === 'hide' ? MASK : lead + MASK);
    assert.deepEqual(calls, [raw]);
  }
});

test('a policy-hidden value is fitted as one replacement', () => {
  withCodexDisplay(createCodexDisplay(() => undefined), () => {
    assert.equal(codexPublishedText('hidden wording', { maxLength: 9, canonical: true, role: 'label' }), undefined);
    assert.equal(codexPublishedText('hidden wording', { maxLength: 10, canonical: true, role: 'label' })?.text, MASK);
  });
});
