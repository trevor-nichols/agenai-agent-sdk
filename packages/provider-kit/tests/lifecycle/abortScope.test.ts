// ------------------------------------------------------------------------------------------------
//                abortScope.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';

import {
  AbortScopeError,
  createAbortScope,
} from '../../src/index.js';

test('abort scope propagates owner cancellation and removes all source listeners', () => {
  const owner = new AbortController();
  const caller = new AbortController();
  const scope = createAbortScope({
    ownerSignal: owner.signal,
    callerSignal: caller.signal,
  });

  assert.equal(getEventListeners(owner.signal, 'abort').length, 1);
  assert.equal(getEventListeners(caller.signal, 'abort').length, 1);
  owner.abort('owner_stopped');
  assert.equal(scope.signal.aborted, true);
  assert.equal(scope.signal.reason, 'owner_stopped');
  assert.equal(getEventListeners(owner.signal, 'abort').length, 0);
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);

  caller.abort('unrelated_late_abort');
  assert.equal(scope.signal.reason, 'owner_stopped');
});

test('abort scope handles already-aborted callers and isolates sibling scopes', () => {
  const caller = new AbortController();
  caller.abort('caller_canceled');
  const aborted = createAbortScope({ callerSignal: caller.signal });
  assert.equal(aborted.signal.aborted, true);
  assert.equal(aborted.signal.reason, 'caller_canceled');

  const owner = new AbortController();
  const first = createAbortScope({ ownerSignal: owner.signal });
  const second = createAbortScope({ ownerSignal: owner.signal });
  first.abort('first_only');
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  owner.abort('owner_stopped');
  assert.equal(second.signal.reason, 'owner_stopped');
});

test('abort scope attaches one listener when owner and caller authority are identical', () => {
  const authority = new AbortController();
  const scope = createAbortScope({
    ownerSignal: authority.signal,
    callerSignal: authority.signal,
  });

  assert.equal(getEventListeners(authority.signal, 'abort').length, 1);
  scope.dispose();
  assert.equal(getEventListeners(authority.signal, 'abort').length, 0);
});

test('abort scope expires past deadlines with a native timeout reason', () => {
  const scope = createAbortScope({
    deadline: new Date(1_000),
    now: () => 1_001,
  });
  assert.equal(scope.signal.aborted, true);
  assert.equal(scope.signal.reason instanceof DOMException, true);
  assert.equal((scope.signal.reason as DOMException).name, 'TimeoutError');
});

test('abort scope disposal removes listeners without canceling the operation', () => {
  const owner = new AbortController();
  const caller = new AbortController();
  const scope = createAbortScope({
    ownerSignal: owner.signal,
    callerSignal: caller.signal,
  });
  scope.dispose();
  scope.dispose();
  assert.equal(scope.signal.aborted, false);
  assert.equal(getEventListeners(owner.signal, 'abort').length, 0);
  assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
  owner.abort('after-dispose');
  assert.equal(scope.signal.aborted, false);
});

test('abort scope rejects invalid deadlines', () => {
  assert.throws(
    () => createAbortScope({ deadline: new Date(Number.NaN) }),
    (error: unknown) => (
      error instanceof AbortScopeError && error.kind === 'invalid_deadline'
    ),
  );
});

test('abort scope delivers cancellation before detaching its source listeners', () => {
  const owner = new AbortController();
  const caller = new AbortController();
  const scope = createAbortScope({ ownerSignal: owner.signal, callerSignal: caller.signal });
  const listenerCounts: number[] = [];
  scope.signal.addEventListener('abort', () => {
    listenerCounts.push(getEventListeners(caller.signal, 'abort').length);
  });
  owner.abort(new Error('owner closed'));
  listenerCounts.push(getEventListeners(caller.signal, 'abort').length);
  assert.deepEqual(listenerCounts, [1, 0]);
});
