// ------------------------------------------------------------------------------------------------
//                cleanupScope.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CleanupScopeError,
  createCleanupScope,
} from '../../src/index.js';

test('cleanup scope disposes every operation once in reverse registration order', async () => {
  const order: string[] = [];
  const scope = createCleanupScope();
  scope.defer(() => { order.push('first'); });
  scope.defer(async () => { order.push('second'); });
  scope.defer(() => { order.push('third'); });

  const firstDisposal = scope.dispose();
  const joinedDisposal = scope.dispose();
  assert.equal(joinedDisposal, firstDisposal);
  await firstDisposal;
  await scope.dispose();
  assert.deepEqual(order, ['third', 'second', 'first']);
});

test('cleanup scope attempts all operations and retries only failed ownership', async () => {
  const order: string[] = [];
  const firstFailure = new Error('first failed');
  const secondFailure = new Error('second failed');
  let firstAttempts = 0;
  let secondAttempts = 0;
  const scope = createCleanupScope();
  scope.defer(() => {
    order.push('first');
    firstAttempts += 1;
    if (firstAttempts === 1) throw firstFailure;
  });
  scope.defer(() => {
    order.push('second');
    secondAttempts += 1;
    if (secondAttempts === 1) throw secondFailure;
  });
  scope.defer(() => {
    order.push('third');
  });

  await assert.rejects(scope.dispose(), (error: unknown) => {
    assert.ok(error instanceof CleanupScopeError);
    assert.equal(error.kind, 'cleanup_failed');
    assert.equal(error.failureCount, 2);
    assert.deepEqual(error.failures, [secondFailure, firstFailure]);
    assert.ok(Object.isFrozen(error.failures));
    return true;
  });
  assert.deepEqual(order, ['third', 'second', 'first']);
  await scope.dispose();
  await scope.dispose();
  assert.deepEqual(order, [
    'third',
    'second',
    'first',
    'second',
    'first',
  ]);
});

test('cleanup scope bounds ownership and rejects registration after disposal', async () => {
  assert.throws(
    () => createCleanupScope({ maximumOperations: 0 }),
    { kind: 'invalid_limit' },
  );
  const scope = createCleanupScope({ maximumOperations: 1 });
  scope.defer(() => undefined);
  assert.throws(() => scope.defer(() => undefined), { kind: 'overflow' });
  await scope.dispose();
  assert.throws(
    () => scope.defer(() => undefined),
    { kind: 'already_disposed' },
  );
});

test('cleanup scope tracks duplicate function registrations as distinct ownership', async () => {
  let attempts = 0;
  const operation = () => {
    attempts += 1;
    if (attempts === 1) throw new Error('latest ownership failed');
  };
  const scope = createCleanupScope();
  scope.defer(operation);
  scope.defer(operation);

  await assert.rejects(scope.dispose(), {
    kind: 'cleanup_failed',
    failureCount: 1,
  });
  assert.equal(attempts, 2);

  await scope.dispose();
  assert.equal(attempts, 3);
});
