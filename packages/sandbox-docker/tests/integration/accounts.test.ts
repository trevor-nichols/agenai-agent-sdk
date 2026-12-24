// ------------------------------------------------------------------------------------------------
//                accounts.test.ts - Synthetic Linux Docker account isolation and crash recovery
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { parseSandboxRecoveryRecord } from '@agen-ai/sandbox';
import type { SandboxRecoveryRecord } from '@agen-ai/sandbox';
import { accountSuite, denied } from './support/accountEngine.js';
import { holdGuest, identity, login, rotate, runGuest, verify } from './support/accountGuest.js';
import { resourceId, sandboxRequest } from './support/common.js';

type Fixture = Awaited<ReturnType<typeof accountSuite>>;
const request = sandboxRequest({ executionTimeoutMs: 180_000 });

async function signIn(fixture: Fixture, marker: string) {
  const reference = await fixture.create();
  const record = await fixture.store.withLease(reference, 'login', request, async ({ sandbox, verifyIdentity }) => {
    await fixture.attached(reference, sandbox.recoveryRecord);
    await runGuest(sandbox, login, marker);
    verifyIdentity(identity);
    return sandbox.recoveryRecord;
  });
  await fixture.retained(reference, record);
  assert.deepEqual(await fixture.store.inspect(reference), { state: 'ready' });
  return reference;
}

function denyWork(fixture: Fixture, reference: string, code: 'busy' | 'sign_in_required' | 'needs_reconciliation' | 'needs_verification') {
  return denied(fixture.store.withLease(reference, 'work', request, async () => assert.fail('Forbidden writer admitted.')), code);
}

async function killWriter(fixture: Fixture, reference: string) {
  const child = fork(new URL('./fixtures/accountController.ts', import.meta.url), [JSON.stringify(fixture.options), reference], {
    execArgv: ['--import', 'tsx'], env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 120_000, killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  try {
    const [message] = await Promise.race([once(child, 'message'), closed.then(() => assert.fail('Controller exited before attachment.'))]);
    const record = parseSandboxRecoveryRecord(message);
    await fixture.attached(reference, record);
    await fixture.checkJournal();
    assert.deepEqual(await fixture.store.inspect(reference), { state: 'busy' });
    await denyWork(fixture, reference, 'busy');
    await denied(fixture.store.remove(reference), 'busy');
    await denied(fixture.store.reconcile(reference), 'busy');
    assert(child.kill('SIGKILL'));
    assert.deepEqual(await closed, [null, 'SIGKILL']);
    return record;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
}

test('a restarted writer sees only the rotated account and must be reconciled after SIGKILL', { timeout: 300_000 }, async (t) => {
  const fixture = await accountSuite(t, 'account-crash');
  const { store } = fixture;
  const reference = await signIn(fixture, 'initial');
  const first = await store.withLease(reference, 'work', request, async ({ sandbox, verifyIdentity }) => {
    verifyIdentity(identity);
    await fixture.attached(reference, sandbox.recoveryRecord);
    await runGuest(sandbox, verify + rotate, 'initial', 'rotated');
    return sandbox.recoveryRecord;
  });
  await fixture.retained(reference, first);

  const crashed = await killWriter(fixture, reference);
  assert.notEqual(resourceId(crashed, 'storage'), resourceId(first, 'storage'));
  assert.deepEqual(await store.inspect(reference), { state: 'needs_reconciliation' });
  await denyWork(fixture, reference, 'needs_reconciliation');
  assert.equal((await fixture.backend.reconcile(crashed)).kind, 'conflict');
  await fixture.attached(reference, crashed);
  assert.deepEqual(await store.reconcile(reference), { state: 'needs_verification' });
  await fixture.retained(reference, crashed);
  await denyWork(fixture, reference, 'needs_verification');

  for (const purpose of ['verify', 'work'] as const) {
    const record = await store.withLease(reference, purpose, request, async ({ sandbox, verifyIdentity }) => {
      await fixture.attached(reference, sandbox.recoveryRecord);
      await runGuest(sandbox, verify, 'rotated-updated');
      verifyIdentity(identity);
      return sandbox.recoveryRecord;
    });
    await fixture.retained(reference, record);
    assert.deepEqual(await store.inspect(reference), { state: 'ready' });
  }
  await fixture.remove(reference);
  await fixture.remove(reference);
  await denyWork(fixture, reference, 'sign_in_required');
});

test('unexpected account files and dotfiles prevent activation without exposing state', { timeout: 180_000 }, async (t) => {
  const fixture = await accountSuite(t, 'account-layout');
  for (const file of ['unexpected-state', '.unexpected-state']) {
    const reference = await fixture.create();
    let written: SandboxRecoveryRecord | undefined;
    await denied(fixture.store.withLease(reference, 'login', request, async ({ sandbox, verifyIdentity }) => {
      await fixture.attached(reference, sandbox.recoveryRecord);
      await runGuest(sandbox, login + 'cp /account/auth.json "/account/$2"', 'invalid', file);
      verifyIdentity(identity);
      written = sandbox.recoveryRecord;
    }), 'unavailable');
    assert(written, 'The guest must have written the unexpected state before login fails.');
    await fixture.retained(reference, written);
    await fixture.checkJournal();
    assert.deepEqual(await fixture.store.inspect(reference), { state: 'signed_out' });
    await denyWork(fixture, reference, 'sign_in_required');
    await fixture.remove(reference);
  }
});

function startPeer(fixture: Fixture, reference: string, marker: string) {
  const ready = Promise.withResolvers<SandboxRecoveryRecord>();
  const command = Promise.withResolvers<'cancel' | 'continue'>();
  const result = fixture.store.withLease(reference, 'work', request, async ({ sandbox, verifyIdentity }) => {
    verifyIdentity(identity);
    const resume = await holdGuest(sandbox, marker);
    ready.resolve(sandbox.recoveryRecord);
    if (await command.promise === 'cancel') throw new Error('callback-private');
    await resume();
    return marker;
  });
  void result.catch(ready.reject);
  return { reference, ready: ready.promise, release: command.resolve, result };
}

test('four concurrent account writers stay isolated while one live callback fails', { timeout: 300_000 }, async (t) => {
  const fixture = await accountSuite(t, 'account-peers');
  const markers = ['alpha', 'bravo', 'charlie', 'delta'];
  const references: string[] = [];
  for (const marker of markers) references.push(await signIn(fixture, marker));
  const peers = references.map((reference, index) => startPeer(fixture, reference, markers[index]));
  const [cancelled, ...siblings] = peers;
  try {
    const records = await Promise.all(peers.map(({ ready }) => ready));
    assert.equal(new Set(records.map((record) => resourceId(record, 'storage'))).size, 4);
    for (const peer of peers) await fixture.attached(peer.reference, await peer.ready);

    cancelled.release('cancel');
    await denied(cancelled.result, 'unavailable');
    await fixture.retained(cancelled.reference, await cancelled.ready);
    await denyWork(fixture, cancelled.reference, 'needs_verification');
    await fixture.checkJournal();
    for (const sibling of siblings) await fixture.attached(sibling.reference, await sibling.ready);
    for (const sibling of siblings) sibling.release('continue');
    assert.deepEqual(await Promise.all(siblings.map(({ result }) => result)), markers.slice(1));
    for (const sibling of siblings) {
      await fixture.retained(sibling.reference, await sibling.ready);
      assert.deepEqual(await fixture.store.inspect(sibling.reference), { state: 'ready' });
    }
  } finally {
    for (const peer of peers) peer.release('cancel');
    await Promise.allSettled(peers.map(({ result }) => result));
  }
});
