// ------------------------------------------------------------------------------------------------
//                environmentRead.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createProviderEnvironmentReadOwner,
} from '../../src/index.js';

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('provider environment read owner rejects overlap while a canceled native read is still settling', async () => {
  const pending = Promise.withResolvers<number>();
  const caller = new AbortController();
  const operationSignal = Promise.withResolvers<AbortSignal>();
  const owner = createProviderEnvironmentReadOwner({
    onDeadline: () => assert.fail('unexpected deadline'),
  });
  try {
    const first = owner.run(async (signal) => {
      operationSignal.resolve(signal);
      return pending.promise;
    }, caller.signal);
    await Promise.resolve();
    const nativeSignal = await operationSignal.promise;

    const callerReason = new Error('caller-left');
    caller.abort(callerReason);
    assert.equal(nativeSignal.aborted, true);
    assert.throws(
      () => owner.run(async () => 2, new AbortController().signal),
      /provider_environment_read_in_progress/u,
    );

    let firstSettled = false;
    void first.then(() => { firstSettled = true; }, () => { firstSettled = true; });
    await tick();
    assert.equal(firstSettled, false);

    pending.resolve(1);
    assert.equal(await first, 1);
    await owner.drain();
    assert.equal(await owner.run(async () => 2, new AbortController().signal), 2);
  } finally {
    pending.resolve(1);
    owner.dispose();
  }
});

test('pre-aborted provider environment reads perform no operation and preserve the abort reason', async () => {
  const caller = new AbortController();
  const reason = new Error('already-left');
  caller.abort(reason);
  let calls = 0;
  let deadlines = 0;
  const owner = createProviderEnvironmentReadOwner({
    onDeadline: () => { deadlines += 1; },
  });
  try {
    assert.throws(
      () => owner.run(async () => { calls += 1; return 1; }, caller.signal),
      (error: unknown) => error === reason,
    );
    assert.equal(calls, 0);
    assert.equal(deadlines, 0);
  } finally {
    owner.dispose();
  }
});

test('provider environment deadline calls back once, aborts the native signal, and retires admission', async () => {
  const pending = Promise.withResolvers<number>();
  const signals: AbortSignal[] = [];
  const deadlineErrors: Error[] = [];
  const owner = createProviderEnvironmentReadOwner({
    deadlineMs: 10,
    onDeadline: (error) => { deadlineErrors.push(error); },
  });
  try {
    const first = owner.run(async (signal) => {
      signals.push(signal);
      return pending.promise;
    }, new AbortController().signal);
    await Promise.resolve();
    for (let attempt = 0; attempt < 30 && deadlineErrors.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(deadlineErrors.length, 1);
    assert.equal(signals[0]?.aborted, true);
    assert.throws(
      () => owner.run(async () => 2, new AbortController().signal),
      /provider_environment_control_deadline/u,
    );

    pending.resolve(1);
    assert.equal(await first, 1);
    await tick();
    assert.equal(deadlineErrors.length, 1);
  } finally {
    pending.resolve(1);
    owner.dispose();
  }
});

test('provider environment disposal aborts admission immediately and drain joins the retained operation', async () => {
  const pending = Promise.withResolvers<number>();
  const signals: AbortSignal[] = [];
  const owner = createProviderEnvironmentReadOwner({
    onDeadline: () => assert.fail('unexpected deadline'),
  });
  const first = owner.run(async (signal) => {
    signals.push(signal);
    return pending.promise;
  }, new AbortController().signal);
  await Promise.resolve();
  owner.dispose();

  assert.equal(signals[0]?.aborted, true);
  assert.throws(
    () => owner.run(async () => 2, new AbortController().signal),
    /provider_environment_control_retired/u,
  );

  let drained = false;
  const draining = owner.drain().then(() => { drained = true; });
  await tick();
  assert.equal(drained, false);
  pending.resolve(1);
  assert.equal(await first, 1);
  await draining;
  assert.equal(drained, true);
});

test('provider environment read owner enforces the referenced thirty-second maximum deadline', () => {
  assert.throws(
    () => createProviderEnvironmentReadOwner({ deadlineMs: 0, onDeadline: () => undefined }),
    /provider_environment_deadline_invalid/u,
  );
  assert.throws(
    () => createProviderEnvironmentReadOwner({ deadlineMs: 30_001, onDeadline: () => undefined }),
    /provider_environment_deadline_invalid/u,
  );
});

test('selected revalidation waits for inventory I/O and bounds queued callers', async () => {
  const response = Promise.withResolvers<number>();
  const waitingCaller = new AbortController();
  const signals: AbortSignal[] = [];
  let selectionCalls = 0;
  const owner = createProviderEnvironmentReadOwner({ onDeadline: () => assert.fail('unexpected deadline') });
  try {
    const reading = owner.run(async (signal) => { signals.push(signal); return response.promise; }, new AbortController().signal);
    await tick();
    const waiting = owner.runWhenIdle(async () => { selectionCalls++; return 2; }, waitingCaller.signal);
    await assert.rejects(owner.runWhenIdle(async () => 3, new AbortController().signal), /selection_capacity/u);
    const reason = new Error('turn canceled while waiting');
    waitingCaller.abort(reason);
    await assert.rejects(waiting, (error) => error === reason);
    assert.equal(selectionCalls, 0);
    assert.equal(signals[0]?.aborted, false, 'canceling the queued turn cannot abort inventory I/O');

    const selected = owner.runWhenIdle(async () => { selectionCalls++; return 2; }, new AbortController().signal);
    await tick();
    assert.equal(selectionCalls, 0);
    response.resolve(1);
    assert.equal(await reading, 1);
    assert.equal(await selected, 2);
    assert.equal(selectionCalls, 1);
  } finally { response.resolve(1); owner.dispose(); await owner.drain(); }
});

test('owner retirement rejects queued selection without releasing native I/O early', async () => {
  const response = Promise.withResolvers<number>();
  const owner = createProviderEnvironmentReadOwner({ onDeadline: () => assert.fail('unexpected deadline') });
  let selectionCalls = 0;
  try {
    const reading = owner.run(async () => response.promise, new AbortController().signal);
    const settledReading = reading.catch(() => undefined);
    const selected = owner.runWhenIdle(async () => { selectionCalls++; return 2; }, new AbortController().signal);
    await tick();
    owner.dispose();
    await assert.rejects(selected, /control_retired/u);
    assert.equal(selectionCalls, 0);
    let drained = false;
    const draining = owner.drain().then(() => { drained = true; });
    await tick();
    assert.equal(drained, false);
    response.resolve(1);
    await settledReading;
    await draining;
  } finally { response.resolve(1); owner.dispose(); await owner.drain(); }
});

test('native deadline rejects queued selection even when the native getter never settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response = Promise.withResolvers<number>();
  let deadlineCalls = 0;
  const owner = createProviderEnvironmentReadOwner({ deadlineMs: 20, onDeadline: () => { deadlineCalls++; } });
  let selectionCalls = 0;
  try {
    const reading = owner.run(async () => response.promise, new AbortController().signal);
    const settledReading = reading.catch(() => undefined);
    const selected = owner.runWhenIdle(async () => { selectionCalls++; return 2; }, new AbortController().signal);
    await Promise.resolve();
    const rejected = assert.rejects(selected, /control_deadline/u);
    t.mock.timers.tick(20);
    await rejected;
    assert.equal(selectionCalls, 0);
    assert.equal(deadlineCalls, 1);
    response.resolve(1);
    await settledReading;
  } finally { response.resolve(1); owner.dispose(); await owner.drain(); t.mock.timers.reset(); }
});
