// ------------------------------------------------------------------------------------------------
//                awaitSignal.test.ts - Abortable waiting keeps late native ownership observable
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';

import { awaitSignal } from '../../src/index.js';

test('abort returns the original reason and forwards an eventual result for cleanup', async () => {
  const lifetime = new AbortController();
  const native = Promise.withResolvers<string>();
  const late: string[] = [];
  const observed = awaitSignal({
    operation: native.promise,
    signal: lifetime.signal,
    onLateResolution: (result) => { late.push(result); },
  });
  const reason = new Error('caller left');
  lifetime.abort(reason);
  await assert.rejects(observed, (error: unknown) => error === reason);
  assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0);
  native.resolve('native lease');
  await native.promise;
  assert.deepEqual(late, ['native lease']);
});

test('a finished operation returns its value and releases the abort listener', async () => {
  const lifetime = new AbortController();
  const value = await awaitSignal({ operation: Promise.resolve('receipt'), signal: lifetime.signal });
  assert.equal(value, 'receipt');
  assert.equal(getEventListeners(lifetime.signal, 'abort').length, 0);
});
