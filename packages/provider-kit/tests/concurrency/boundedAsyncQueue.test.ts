// ------------------------------------------------------------------------------------------------
//                boundedAsyncQueue.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';

import {
  BoundedAsyncQueueError,
  createBoundedAsyncQueue,
} from '../../src/index.js';

function hasKind(kind: BoundedAsyncQueueError['kind']) {
  return (error: unknown): boolean => (
    error instanceof BoundedAsyncQueueError && error.kind === kind
  );
}

test('bounded queue preserves FIFO order, polling, and direct waiter handoff', async () => {
  const queue = createBoundedAsyncQueue<string>({ maximumItems: 2 });
  queue.push('first');
  queue.push('second');
  assert.equal(await queue.next(), 'first');
  assert.equal(queue.poll(), 'second');
  assert.equal(queue.poll(), null);

  const pending = queue.next();
  queue.push('handoff');
  assert.equal(await pending, 'handoff');
  assert.equal(queue.poll(), null);
});

test('bounded queue retains item and byte overflow failures', async () => {
  const byItems = createBoundedAsyncQueue<string>({ maximumItems: 1 });
  byItems.push('first');
  assert.throws(() => byItems.push('second'), hasKind('overflow'));
  await assert.rejects(byItems.next(), hasKind('overflow'));
  assert.throws(() => byItems.poll(), hasKind('overflow'));

  const byBytes = createBoundedAsyncQueue<string>({
    maximumItems: 4,
    maximumBytes: 5,
    measureBytes: (value) => Buffer.byteLength(value, 'utf8'),
  });
  byBytes.push('123');
  assert.throws(() => byBytes.push('456'), hasKind('overflow'));
  await assert.rejects(byBytes.next(), hasKind('overflow'));
});

test('bounded queue rejects invalid configuration and measurement', () => {
  for (const maximumItems of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => createBoundedAsyncQueue({ maximumItems }),
      hasKind('invalid_limit'),
    );
  }
  assert.throws(
    () => createBoundedAsyncQueue({
      maximumItems: 1,
      maximumBytes: 10,
    }),
    hasKind('invalid_limit'),
  );
  assert.throws(
    () => createBoundedAsyncQueue({
      maximumItems: 1,
      measureBytes: () => 1,
    }),
    hasKind('invalid_limit'),
  );

  const invalidItem = createBoundedAsyncQueue<string>({
    maximumItems: 1,
    maximumBytes: 10,
    measureBytes: () => 0,
  });
  assert.throws(() => invalidItem.push('value'), hasKind('invalid_item'));

  const measurementFailure = new Error('measurement failed');
  const failedMeasurement = createBoundedAsyncQueue<string>({
    maximumItems: 1,
    maximumBytes: 10,
    measureBytes: () => {
      throw measurementFailure;
    },
  });
  assert.throws(
    () => failedMeasurement.push('value'),
    (error: unknown) => (
      error instanceof BoundedAsyncQueueError
      && error.kind === 'invalid_item'
      && error.cause === measurementFailure
    ),
  );
});

test('bounded queue rejects nullish items reserved by the polling contract', () => {
  const queue = createBoundedAsyncQueue<unknown>({ maximumItems: 1 });
  assert.throws(() => queue.push(null), hasKind('invalid_item'));
  assert.throws(() => queue.push(undefined), hasKind('invalid_item'));
});

test('bounded queue abort removes only its waiter and leaves the queue usable', async () => {
  const queue = createBoundedAsyncQueue<string>({ maximumItems: 1 });
  const controller = new AbortController();
  const pending = queue.next(controller.signal);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort('caller_canceled');
  await assert.rejects(pending, hasKind('aborted'));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  queue.push('after-abort');
  assert.equal(await queue.next(), 'after-abort');
});

test('bounded queue wraps retained failures and closes pending waiters', async () => {
  const failure = new Error('event pump failed');
  const failed = createBoundedAsyncQueue<string>({ maximumItems: 1 });
  const failedWaiter = failed.next();
  failed.fail(failure);
  await assert.rejects(
    failedWaiter,
    (error: unknown) => (
      error instanceof BoundedAsyncQueueError
      && error.kind === 'failed'
      && error.cause === failure
    ),
  );
  failed.push('ignored');
  assert.throws(() => failed.poll(), hasKind('failed'));

  const closed = createBoundedAsyncQueue<string>({ maximumItems: 1 });
  closed.push('discarded');
  const first = closed.next();
  assert.equal(await first, 'discarded');
  const pending = closed.next();
  closed.close();
  await assert.rejects(pending, hasKind('closed'));
  await assert.rejects(closed.next(), hasKind('closed'));
  closed.push('ignored');
  assert.equal(closed.poll(), null);
});
