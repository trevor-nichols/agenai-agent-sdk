// ------------------------------------------------------------------------------------------------
//                credentialCompare.test.ts - The comparator's one allowance for D56's hold, and nothing wider (checklist 6)
// ------------------------------------------------------------------------------------------------
// The guarded ordinary run may publish one run of an item's text later than the credential-free run: a
// run that may begin a protected value, held to just before that item's `item.completed`. A run that is
// only somewhere inside a protected value, or text moved behind another item's text, is an alteration.

import assert from 'node:assert/strict';
import test from 'node:test';

import { credentialFailures } from './support/credentialCompare.js';
import type { ReplayResult } from './support/replay.js';

const event = (type: string, payload: Record<string, unknown>) => ({ kind: 'event', event: { type, turnId: 'turn-1', payload } });
const started = (itemId: string) => event('item.started', { itemId, itemKind: 'assistant_message', status: 'in_progress' });
const completed = (itemId: string) => event('item.completed', { itemId, itemKind: 'assistant_message', status: 'completed' });
const delta = (itemId: string, text: string) => event('content.delta', { itemId, streamKind: 'assistant_text', delta: text });
const run = (outputs: readonly unknown[]): ReplayResult => ({ outputs: outputs as never, requests: [], replies: [], delivered: new Set(), written: [],
  diagnostics: [], errors: [], returned: [], deadlineHit: false });

/** The verdict when `ordinary` (guarded) publishes `late` and the credential-free run `early`, protecting `credential`. */
function verdict(credential: string, early: readonly unknown[], late: readonly unknown[]): string[] {
  const twin = credential.replace(/./gu, 'z');
  return credentialFailures('compare', { credential: [credential, twin], protectedValues: [credential], planted: run(late), ordinary: run(late),
    baseline: run(early), callbacks: [] }).filter((failure) => failure.includes('altered ordinary output'));
}

test('a held run that may begin a protected value, published just before its item completes, is the guard\'s hold', () => {
  assert.deepEqual(verdict('xyz-0123456789abcdef', [started('a'), delta('a', 'xyz'), started('b'), completed('b'), completed('a')],
    [started('a'), started('b'), completed('b'), delta('a', 'xyz'), completed('a')]), []);
});

test('a held run that is only inside a protected value, never its beginning, is an alteration', () => {
  assert.equal(verdict('q-xyz-0123456789abcdef', [started('a'), delta('a', 'xyz'), started('b'), completed('b'), completed('a')],
    [started('a'), started('b'), completed('b'), delta('a', 'xyz'), completed('a')]).length, 1);
});

test('text moved behind another item\'s text, not to just before its own item completes, is an alteration', () => {
  const crossed = (first: string, second: string) => [started('a'), started('b'), delta(first, first === 'a' ? 'xyz' : 'bb'),
    delta(second, second === 'a' ? 'xyz' : 'bb'), completed('b'), completed('a')];
  assert.equal(verdict('xyz-0123456789abcdef', crossed('a', 'b'), crossed('b', 'a')).length, 1);
});
