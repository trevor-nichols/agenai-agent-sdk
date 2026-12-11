// ------------------------------------------------------------------------------------------------
//                disposalPublic.test.ts - The real close() and dispose(), reentered with other inputs, under fake time, every put-back fate: item 7 at every event (reviews 32 A, 42 A, 6 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { drivePublic, type PublicStep, type PutBackFate } from './support/disposalPublic.js';
import { createPublicJudge } from './support/disposalPublicModel.js';

const FATES: readonly PutBackFate[] = ['answered', 'refused', 'never', 'reset'];
/** Close, its reentry from the application's abort listener, disposal and both deadlines, reached exactly, in each order item 7 distinguishes. */
const ORDERS: readonly (readonly PublicStep[])[] = [
  ['close', 'answer', 'dispose'],
  ['close', 'close-deadline', 'answer', 'dispose'],
  ['close', 'close-deadline', 'dispose', 'dispose-deadline', 'answer'],
  ['close', 'dispose', 'close-deadline', 'dispose-deadline', 'answer'],
  ['close', 'dispose', 'answer'],
  ['close', 'reenter', 'close-deadline', 'dispose-deadline', 'answer'],
  ['close', 'reenter', 'answer'],
  ['dispose', 'dispose', 'dispose-deadline', 'answer'],
  ['dispose', 'answer'],
  ['reenter-dispose', 'answer'],
  ['close', 'reenter-dispose', 'close-deadline', 'dispose-deadline', 'answer'],
];

test('the real close() and dispose() of a spawned instance, close asked again from the application\'s abort listener with another reason and '
  + 'an aborted signal, disposal twice and reentered synchronously from its own abort, both deadlines reached exactly under fake time, the '
  + 'put-back answered, refused, never answered or reset: every return, report and repeated call as item 7 says, judged as it happens',
{ timeout: 600_000 }, async (t) => {
  let runs = 0;
  const failures: string[] = [];
  for (const fate of FATES) {
    for (const order of ORDERS) {
      const [judge, violations] = [createPublicJudge(fate), [] as string[]];
      await drivePublic(fate, order, (event) => { violations.push(...judge(event)); });
      if (violations.length > 0) failures.push(JSON.stringify({ fate, order, violations }));
      runs += 1;
    }
  }
  t.diagnostic(`${runs} schedules`);
  for (const failure of failures) t.diagnostic(failure.slice(0, 600));
  assert.deepEqual(failures, []);
});
