// ------------------------------------------------------------------------------------------------
//                startupCleanup.test.ts - Retained startup cleanup and disposal ownership
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProviderStartupCleanupOwner, ProviderStartupCleanupError } from '../../src/index.js';

test('new startup waits for the exact retained cleanup and leaves it owned after a failed retry', async () => {
  const owner = createProviderStartupCleanupOwner(1);
  const actions: string[] = [];
  const pending = new ProviderStartupCleanupError([new Error('native startup failed')], async () => {
    actions.push('retry cleanup');
    if (actions.length === 1) throw new Error('native cleanup is busy');
  });
  await assert.rejects(owner.run(async () => { throw pending; }), (error: unknown) => error === pending);
  const start = async () => { actions.push('start'); return 'session'; };
  await assert.rejects(owner.run(start), (error: unknown) => error === pending);
  assert.equal(await owner.run(start), 'session');
  assert.deepEqual(actions, ['retry cleanup', 'retry cleanup', 'start']);
});

test('disposal joins an entered startup and prevents subsequent admission', async () => {
  const owner = createProviderStartupCleanupOwner(1);
  const entered = Promise.withResolvers<void>();
  const session = Promise.withResolvers<string>();
  const starting = owner.run(async () => { entered.resolve(); return session.promise; });
  await entered.promise;
  await assert.rejects(owner.run(async () => 'other session'), { reasonCode: 'provider_startup_cleanup_capacity_exhausted' });
  const actions: string[] = [];
  const disposed = owner.dispose().then(() => { actions.push('disposed'); });
  await assert.rejects(owner.run(async () => 'other session'), { reasonCode: 'provider_startup_cleanup_owner_disposed' });
  assert.deepEqual(actions, []);
  session.resolve('original session');
  assert.equal(await starting, 'original session');
  await disposed;
  assert.deepEqual(actions, ['disposed']);
});
