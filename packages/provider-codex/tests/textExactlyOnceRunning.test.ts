// ------------------------------------------------------------------------------------------------
//                textExactlyOnceRunning.test.ts - An open copy between two delta runs, at every split point, keeps every character once - Dependencies: support/textExactlyOnce
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { FINAL, ROUTES, TEXT, boundaries, casesOf, playExact, streamed, wrong, type PartStep } from './support/textExactlyOnce.js';

const POINTS = boundaries(TEXT).length;

/**
 * Codex's pieces up to `split`, its `item/completed` with a status the provider does not know (the item stays
 * open) holding the text up to `copied`, behind or ahead of the pieces, then the pieces from `split` on, then
 * the final copy.
 */
const between = (text: string, split: number, copied: number, scalars: boolean): PartStep[] => {
  const run = (slice: string) => streamed(scalars ? [...slice] : [slice]);
  return [...run(text.slice(0, split)), ['running', copied], ...run(text.slice(split)), FINAL];
};

for (const [name, route] of Object.entries(ROUTES).filter(([, value]) => value.open)) {
  test(`${name}: an open copy at every split point between two delta runs, holding the text up to any point, keeps every character once`, async () => {
    const cases = casesOf(route, TEXT, (text) => boundaries(text).flatMap((split) => boundaries(text).flatMap((copied) => [
      between(text, split, copied, false),
      between(text, split, copied, true),
      [...streamed([text.slice(0, split)]), ['running', copied], FINAL] as PartStep[],
    ])));
    assert.equal(cases.length, POINTS * POINTS * 3 * route.kinds.length);
    const run = await playExact(route, cases);
    assert.deepEqual(wrong(route, cases, run.published), []);
  });

  test(`${name}: open copies alone, then the pieces from the start, keep every character once`, async () => {
    const cases = casesOf(route, TEXT, (text) => boundaries(text).flatMap((first) => boundaries(text).filter((next) => next >= first).map((next) => [
      ['running', first], ['running', next], ...streamed([text]), FINAL,
    ] as PartStep[])));
    assert.equal(cases.length, (POINTS * (POINTS + 1) / 2) * route.kinds.length);
    const run = await playExact(route, cases);
    assert.deepEqual(wrong(route, cases, run.published), []);
  });
}
