// ------------------------------------------------------------------------------------------------
//                within.test.ts - Waiting no longer than a signal allows leaves the work observed (review 27 A, item 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { within } from '../src/node/within.js';

test('work whose signal already aborted is observed: its later rejection is no unhandled one', async () => {
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', record);
  try {
    const expired = AbortSignal.abort(new DOMException('The deadline passed.', 'TimeoutError'));
    const failing = Promise.withResolvers<never>();
    await assert.rejects(within(failing.promise, expired), { name: 'TimeoutError' });
    failing.reject(new Error('the work failed after the deadline'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', record);
  }
});
