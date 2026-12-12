// ------------------------------------------------------------------------------------------------
//                holdScope.test.ts - Held output reaching its bound ends only its own process's waits (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';

const settledWithin = (promise: Promise<unknown>, ms = 100) => Promise.race([promise.then(() => true), delay(ms).then(() => false)]);

test('one session\'s held output reaching its bound ends that session\'s own wait, never another server\'s start or refresh', async () => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [],
    { refreshWaitMs: 60_000 });
  let late = 0;
  guard.whenRefreshLate(() => { late += 1; });
  const session = {};
  const other = {};
  const reload = Promise.withResolvers<void>();
  guard.refreshing(reload.promise, session);
  const starting = guard.holding(other);
  const refreshing = guard.holding(other);
  refreshing.sending();
  guard.expire(session);
  assert.equal(late, 1, 'the session\'s own wait ended, reported late');
  assert.equal(await settledWithin(starting.settled), false, 'another server\'s start, its reads not yet sent, still waits');
  assert.equal(await settledWithin(refreshing.settled), false, 'another server\'s refresh still waits');
  starting.done();
  refreshing.done();
  reload.resolve();
  assert.equal(await settledWithin(guard.refreshed() ?? Promise.resolve(), 1_000), true);
  guard.dispose();
});

test('one process\'s reads that fail before the output they held is released warn once; a read failing after the release warns again',
  async () => {
    const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [],
      { refreshWaitMs: 60_000 });
    const scopes: unknown[] = [];
    guard.whenRefreshLate((scope) => { scopes.push(scope); });
    const [server, other] = [{}, {}];
    const configuration = guard.holding(server);
    const settings = guard.holding(server);
    const elsewhere = guard.holding(other);
    configuration.done(false);
    settings.done(false);
    elsewhere.done(false);
    assert.equal(await settledWithin(guard.refreshed() ?? Promise.resolve(), 1_000), true);
    assert.deepEqual(scopes, [server, other], 'one warning for each process\'s release');
    const reload = guard.holding(server);
    reload.done(false);
    assert.equal(await settledWithin(guard.refreshed() ?? Promise.resolve(), 1_000), true);
    assert.deepEqual(scopes, [server, other, server]);
    guard.dispose();
  });

test('held output reaching its bound ends only its own process\'s waits, and only those whose read was sent', async () => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), [], { refreshWaitMs: 60_000 });
  const [busy, starting, reading] = [{}, {}, {}];
  const overflowing = guard.holding(busy);
  overflowing.sending();
  const queued = guard.holding(busy);
  const unsent = guard.holding(starting);
  const sent = guard.holding(reading);
  sent.sending();
  const ended: string[] = [];
  void overflowing.settled.then(() => ended.push('busy'));
  void queued.settled.then(() => ended.push('busy, not yet sent'));
  void unsent.settled.then(() => ended.push('starting'));
  void sent.settled.then(() => ended.push('reading'));
  guard.expire(busy);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ended, ['busy']);
  guard.dispose();
});
