// ------------------------------------------------------------------------------------------------
//                latestValueSubscriptions.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';

import { createLatestValueSubscriptions } from '../../src/index.js';

test('unknown initial state waits for publication and coalesces values at delivery', async () => {
  let current: string | null = null;
  const stream = createLatestValueSubscriptions({ current: () => current, maximumSubscribers: 1 });
  const signal = new AbortController().signal;
  const iterator = stream.observe(signal)[Symbol.asyncIterator]();
  const first = iterator.next();
  await assert.rejects(iterator.next(), /Concurrent/);
  current = 'first';
  stream.publish(current);
  current = 'latest';
  stream.publish(current);
  assert.deepEqual(await first, { done: false, value: 'latest' });
  await iterator.return?.();
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  stream.close();
});

test('owner close removes idle listeners and unblocks readers without retained capacity', async () => {
  const stream = createLatestValueSubscriptions({ current: () => 'initial', maximumSubscribers: 2 });
  const firstSignal = new AbortController().signal;
  const secondSignal = new AbortController().signal;
  const first = stream.observe(firstSignal)[Symbol.asyncIterator]();
  const second = stream.observe(secondSignal)[Symbol.asyncIterator]();
  await first.next();
  await second.next();
  const pending = second.next();
  stream.close();
  assert.deepEqual(await pending, { done: true, value: undefined });
  assert.equal(getEventListeners(firstSignal, 'abort').length, 0);
  assert.equal(getEventListeners(secondSignal, 'abort').length, 0);
  assert.deepEqual(await first.next(), { done: true, value: undefined });
});

test('pre-aborted subscriptions and invalid limits do not retain a subscriber', async () => {
  for (const maximumSubscribers of [0, -1, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createLatestValueSubscriptions({ current: () => 1, maximumSubscribers }));
  }
  const stream = createLatestValueSubscriptions({ current: () => 1, maximumSubscribers: 1 });
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await stream.observe(controller.signal)[Symbol.asyncIterator]().next(),
    { done: true, value: undefined });
  const active = stream.observe(new AbortController().signal)[Symbol.asyncIterator]();
  assert.deepEqual(await active.next(), { done: false, value: 1 });
  stream.close();
});
