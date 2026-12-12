// ------------------------------------------------------------------------------------------------
//                textExactlyOnceCredentials.test.ts - A credential before, across or after every split point is replaced once, against a baseline - Dependencies: support/textExactlyOnce
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FINAL, KEY, ROUTES, baselineProblems, boundaries, casesOf, playExact, streamed, wrong, type PartStep, type Route,
} from './support/textExactlyOnce.js';

const PLACEMENTS = {
  'at the start': `${KEY} 中文 😀`,
  'in the middle': `e\u0301 😀 ${KEY} 中`,
  'at the end': `中 👍🏽 ${KEY}`,
};
/**
 * Every source shape at split `k`, which leaves the key wholly before it, across it at each of the key's
 * points, or wholly after it: the split between pieces and the final copy, and, where the route has them,
 * between pieces and an open copy, or a seeded start.
 */
const around = (route: Route) => (text: string, k: number): PartStep[][] => [
  [...streamed([text.slice(0, k)]), FINAL],
  [...streamed([...text.slice(0, k)]), FINAL],
  ...(route.open ? [
    [...streamed([text.slice(0, k)]), ['running', k], ...streamed([text.slice(k)]), FINAL],
    [...streamed([text.slice(0, k)]), ['running', text.length], ...streamed([text.slice(k)]), FINAL],
    [['running', k], ...streamed([text]), FINAL],
  ] as PartStep[][] : []),
  ...(route.seeded ? [[['start', k], ...streamed([text.slice(k)]), FINAL] as PartStep[]] : []),
];
const shapes = (route: Route) => 2 + (route.open ? 3 : 0) + (route.seeded ? 1 : 0);

for (const [name, route] of Object.entries(ROUTES)) {
  for (const [where, text] of Object.entries(PLACEMENTS)) {
    test(`${name}: a credential ${where}, split at every point, is replaced once and every other character published once`, async () => {
      const cases = casesOf(route, text, (value) => boundaries(value).flatMap((k) => around(route)(value, k)));
      assert.equal(cases.length, boundaries(text).length * shapes(route) * route.kinds.length);
      const [baseline, planted] = await Promise.all([playExact(route, cases), playExact(route, cases, { token: KEY })]);
      assert.deepEqual(wrong(route, cases, baseline.published), []);
      assert.deepEqual(wrong(route, cases, planted.published, (shown) => shown.replace(KEY, '[REDACTED]')), []);
      assert.deepEqual(baselineProblems(baseline, planted), []);
    });
  }
}
