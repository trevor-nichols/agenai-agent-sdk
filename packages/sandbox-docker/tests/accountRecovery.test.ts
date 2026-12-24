// ------------------------------------------------------------------------------------------------
//                accountRecovery.test.ts - No mutation replay across ambiguous or failed checkpoints
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createDockerAccountStore } from '../src/node/index.js';
import { Journal, withJournal } from '../src/node/accounts/journal.js';
import { accounts, denied, linux } from './fixtures/accounts.js';
import { sandboxRequest } from './fixtures/engine.js';

for (const role of ['storage', 'compute', 'export'] as const) {
  test(`a failed ${role} identity checkpoint preserves the resource for explicit recovery`, linux, async (t) => {
    const { engine, reference, login, faults, options } = await accounts(t);
    // The export case also exercises rediscovery in cleanup after losing the original create response.
    if (role === 'export') faults.exportNameMisses = 1;
    const save = Journal.prototype.save;
    let outage = false;
    const disk = t.mock.method(Journal.prototype, 'save', async function (this: Journal, next: Parameters<Journal['save']>[0]) {
      const resource = next.recovery?.resources.find((entry) => entry.role === role);
      if (resource?.identity.kind === 'identified') outage = true;
      if (outage) throw new Error('Simulated journal outage.');
      await save.call(this, next);
    });

    await denied(login(), 'needs_reconciliation');
    assert(outage, 'the resource ID reached the failing journal');
    disk.mock.restore();
    const retained = role === 'storage'
      ? [...engine.volumes.keys()].filter((name) => name.startsWith('agenai-sbx-'))
      : [...engine.containers.values()].filter(({ Name }) => Name.endsWith(`-${role}`));
    assert.equal(retained.length, 1, 'the last durable record still needs the resource to establish its identity');
    if (role === 'export') assert.equal(engine.containers.size, 1, 'compute had its own durable identity and was cleaned up');

    const reopened = createDockerAccountStore(options);
    const before = engine.effects.length;
    assert.equal((await reopened.inspect(reference)).state, 'needs_reconciliation');
    assert.equal((await reopened.reconcile(reference)).state, 'signed_out');
    assert.equal(engine.containers.size, 0);
    assert.equal(engine.volumes.size, 1);
    await reopened.remove(reference);
    assert.equal(engine.volumes.size, 0);
    assert(engine.effects.slice(before).every(({ method }) => method === 'DELETE'), 'no creation or login was replayed');
  });
}

test('a failed account verification before compute dispatch permits cleanup after the Engine recovers', linux, async (t) => {
  const { engine, reference, login, faults, options } = await accounts(t);
  const save = Journal.prototype.save;
  const outage = t.mock.method(Journal.prototype, 'save', async function (this: Journal, next: Parameters<Journal['save']>[0]) {
    await save.call(this, next);
    const compute = next.recovery?.resources.find(({ role }) => role === 'compute');
    if (compute?.identity.kind === 'creating') faults.accountOffline = true;
  });
  await denied(login(), 'needs_reconciliation');
  assert(faults.accountOffline);
  assert.equal(engine.containers.size, 0);
  assert.equal(engine.volumes.size, 2);
  assert(!engine.requests.some(({ method, target }) => method === 'POST' && target.includes('-compute')));
  outage.mock.restore();
  faults.accountOffline = false;

  const reopened = createDockerAccountStore(options);
  const before = engine.effects.length;
  await denied(reopened.remove(reference), 'needs_reconciliation');
  faults.failReservationDelete = true;
  await denied(reopened.reconcile(reference), 'needs_reconciliation');
  faults.failReservationDelete = false;
  assert.equal((await createDockerAccountStore(options).reconcile(reference)).state, 'signed_out');
  assert.equal(engine.volumes.size, 1);
  await reopened.remove(reference);
  assert.equal(engine.volumes.size, 0);
  assert(engine.effects.slice(before).every(({ method }) => method === 'DELETE'));
});

test('an unresolved export still releases verified compute and keeps the account fenced until cleanup', linux, async (t) => {
  const { engine, reference, faults, options, login } = await accounts(t);
  faults.exportNameMisses = Infinity;
  faults.failReservationDelete = true;
  await denied(login(), 'needs_reconciliation');
  const compute = [...engine.containers.values()].find(({ Name }) => Name.endsWith('-compute'));
  const accessor = [...engine.containers.values()].find(({ Name }) => Name.endsWith('-export'));
  const account = [...engine.volumes.keys()].find((name) => name.startsWith('agenai-account-'));
  assert(compute && accessor && account);
  const before = engine.effects.length;
  faults.failReservationDelete = false;
  const reopened = createDockerAccountStore(options);

  const original = compute.Name;
  compute.Name = '/other';
  await denied(reopened.reconcile(reference), 'needs_reconciliation');
  assert.equal(engine.effects.length, before);
  compute.Name = original;

  await denied(reopened.reconcile(reference), 'needs_reconciliation');
  assert.deepEqual([...engine.containers.keys()], [accessor.Id]);
  assert.deepEqual([...engine.volumes.keys()], [account]);
  const retry = createDockerAccountStore(options);
  // The export becomes visible immediately after the first inspection. Defer its deletion until
  // the next reconciliation can durably save its ID, even if every other resource is already gone.
  faults.exportNameMisses = 1;
  await denied(retry.reconcile(reference), 'needs_reconciliation');
  assert.equal(faults.exportNameMisses, 0);
  assert.deepEqual([...engine.containers.keys()], [accessor.Id]);
  await denied(retry.remove(reference), 'needs_reconciliation');
  await denied(login(), 'needs_reconciliation');
  assert.equal((await retry.inspect(reference)).state, 'needs_reconciliation');

  // Once observed, a late export must be recoverable by its exact ID after a failed delete.
  faults.failReservationDelete = true;
  await denied(retry.reconcile(reference), 'needs_reconciliation');
  faults.exportNameMisses = Infinity;
  faults.failReservationDelete = false;
  assert.equal((await createDockerAccountStore(options).reconcile(reference)).state, 'signed_out');
  assert.equal(engine.containers.size, 0);
  assert.deepEqual([...engine.volumes.keys()], [account]);
  assert(engine.effects.slice(before).every(({ method }) => method === 'DELETE'));
});

test('lost volume create responses allow cleanup but never activate or replay a login', linux, async (t) => {
  const { engine, store, reference, faults, login } = await accounts(t);
  faults.loseCreate = true;
  await denied(login(), 'unavailable');
  await denied(login(), 'needs_reconciliation');
  assert.equal((await store.inspect(reference)).state, 'needs_reconciliation');
  assert.equal((await store.reconcile(reference)).state, 'signed_out');
  assert.equal(engine.effects.length, 1);
  assert.equal(engine.volumes.size, 1);
  await store.remove(reference);
  assert.equal(engine.volumes.size, 0);
});

test('lost delete is confirmed by observation while failed deletion must be explicitly retried', linux, async (t) => {
  const { store, reference, faults, login, engine } = await accounts(t);
  await login();
  faults.failRemove = true;
  await denied(store.remove(reference), 'unavailable');
  assert.equal((await store.reconcile(reference)).state, 'needs_reconciliation');
  await denied(store.withLease(reference, 'work', sandboxRequest(), async () => {}), 'needs_reconciliation');
  assert.equal(engine.volumes.size, 1);
  faults.failRemove = false;
  faults.loseRemove = true;
  await denied(store.remove(reference), 'unavailable');
  const count = engine.effects.length;
  assert.equal((await store.reconcile(reference)).state, 'removed');
  await store.remove(reference);
  assert.equal(engine.effects.length, count);
  assert.equal(engine.volumes.size, 0);
});

test('another attachment or substituted fingerprint cannot authorize removal', linux, async (t) => {
  const { store, reference, faults, login, engine } = await accounts(t);
  await login();
  const count = engine.effects.length;
  faults.attached = true;
  await denied(store.remove(reference), 'unavailable');
  faults.attached = false;
  const [volume] = engine.volumes.values();
  volume.CreatedAt = 'replacement';
  await denied(store.remove(reference), 'unavailable');
  assert.equal(engine.effects.length, count);
  assert.equal(engine.volumes.size, 1);
});

test('failed checkpoint, invalid transition data and closed writers cannot replace the authorized record', linux, async (t) => {
  const { options } = await accounts(t);
  const root = join(options.directory, 'isolated');
  await mkdir(root, { mode: 0o700 });
  const ref = randomUUID();
  const late = await withJournal(root, 'test-owner', ref, true, async (journal) => {
    const [generation] = await readdir(root);
    const path = join(root, generation, 'account.json');
    const original = await readFile(path, 'utf8');
    await assert.rejects(journal.save({ state: 'ready' }));
    assert.equal(await readFile(path, 'utf8'), original);
    await assert.rejects(journal.save({ state: 'active', leaseId: ref, purpose: 'work' }));
    await assert.rejects(journal.save({ state: 'active', leaseId: ref, purpose: 'login', fingerprint: `sha256:${'0'.repeat(64)}`,
      undispatched: ['unrelated-create'] }));
    assert.equal(journal.current.state, 'pending');
    return () => journal.save({ state: 'removed' });
  });
  await denied(late(), 'unavailable');
  const state = await withJournal(root, 'test-owner', ref, false, async (journal) => journal.current.state);
  assert.equal(state, 'pending');
});
