// ------------------------------------------------------------------------------------------------
//                capacityLimiter.test.ts - Exact lease ownership across reuse
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createCapacityLimiter } from '../../src/index.js';

test('capacity counts active owners and an old release cannot remove a replacement lease', () => {
  const limiter = createCapacityLimiter<string>(1);
  const first = limiter.acquire('owner');
  assert.throws(() => limiter.acquire('owner'), { kind: 'duplicate_owner' });
  assert.throws(() => limiter.acquire('other'), { kind: 'capacity_exhausted' });
  first.release();
  const second = limiter.acquire('owner');
  first.release();
  assert.deepEqual(limiter.inspect(), { maximum: 1, activeCount: 1, activeOwners: ['owner'] });
  second.release();
  assert.deepEqual(limiter.inspect(), { maximum: 1, activeCount: 0, activeOwners: [] });
});
