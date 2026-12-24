// ------------------------------------------------------------------------------------------------
//                accounts.test.ts - Private ownership, login, continuity and cancellation
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, readFile, rename, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createDockerAccountStore } from '../src/node/index.js';
import { accounts, denied, identity, linux, scope } from './fixtures/accounts.js';
import { gate, sandboxRequest } from './fixtures/engine.js';

test('references are bound to the installation, scope, trust, daemon and generation before any resource effect', linux, async (t) => {
  const { store, reference, options, engine } = await accounts(t);
  const { directory } = options;
  assert.deepEqual(await store.inspect(reference), { state: 'pending' });
  for (const override of [{ owner: 'another' }, { trustBoundary: 'shared' },
    { backend: { ...options.backend, namespace: 'other' } }]) {
    await denied(createDockerAccountStore({ ...options, ...override }).inspect(reference), 'unavailable');
  }
  await denied(store.inspect('../outside'), 'unavailable');
  await denied(store.create({ ...scope, ...{ token: 'inert' } }), 'unavailable');
  engine.setDaemonId('other');
  await denied(store.remove(reference), 'unavailable');
  engine.setDaemonId('daemon-unit-1');
  await chmod(directory, 0o750);
  await denied(store.inspect(reference), 'unavailable');
  await chmod(directory, 0o700);
  const [name] = await readdir(directory);
  const generation = join(directory, name);
  await rename(generation, generation + '-old');
  await symlink(generation + '-old', generation);
  await denied(store.inspect(reference), 'unavailable');
  await rename(generation, generation + '-link');
  await mkdir(generation, { mode: 0o700 });
  await denied(store.inspect(reference), 'unavailable');
  await rename(join(generation + '-old', 'account.json'), join(generation, 'account.json'));
  await denied(store.inspect(reference), 'unavailable');
  assert.deepEqual(engine.effects, []);
});

test('a failed or mismatched identity check is sticky and the next writer must verify the original account', linux, async (t) => {
  const { store, reference, login, engine, options } = await accounts(t);
  const request = sandboxRequest();
  await denied(store.withLease(reference, 'work', request, async () => {}), 'sign_in_required');
  await login();
  const reopened = createDockerAccountStore(options);
  await denied(reopened.withLease(reference, 'work', request, async ({ verifyIdentity }) => {
    assert.throws(() => verifyIdentity('somebody-else'));
    assert.throws(() => verifyIdentity(identity));
  }), 'identity_mismatch');
  await denied(store.withLease(reference, 'work', request, async () => {}), 'needs_verification');
  await denied(store.withLease(reference, 'verify', request, async () => {}), 'identity_mismatch');
  await store.withLease(reference, 'verify', request, async ({ verifyIdentity }) => verifyIdentity(identity));
  assert.equal((await reopened.inspect(reference)).state, 'ready');
  const [name] = await readdir(options.directory);
  const record = await readFile(join(options.directory, name, 'account.json'), 'utf8');
  for (const value of [identity, options.owner, options.directory, 'somebody-else']) assert(!record.includes(value));
  assert.equal(engine.containers.size, 0);
  assert.equal(engine.volumes.size, 1);
});

test('a late callback retains the kernel lock until cleanup and an unknown logout blocks later work', linux, async (t) => {
  const { store, login, engine, reference } = await accounts(t);
  await login();
  const entered = gate();
  const finish = gate();
  const request = sandboxRequest();
  const attempt = store.withLease(reference, 'logout', request, async ({ verifyIdentity }) => {
    verifyIdentity(identity);
    entered.resolve();
    await finish.promise;
    throw new Error('synthetic-secret');
  });
  await Promise.race([entered.promise, attempt]);
  try {
    assert.deepEqual(await store.inspect(reference), { state: 'busy' });
    await denied(store.reconcile(reference), 'busy');
    await denied(store.remove(reference), 'busy');
    await denied(store.withLease(reference, 'work', request, async () => {}), 'busy');
  } finally { finish.resolve(); }
  await denied(attempt, 'unavailable');
  assert.equal((await store.inspect(reference)).state, 'signed_out');
  await denied(store.withLease(reference, 'work', request, async () => {}), 'sign_in_required');
  await store.remove(reference);
  await store.remove(reference);
  assert.equal(engine.volumes.size, 0);
  assert.notEqual(await store.create(scope), reference);
});

test('compatible image defaults work, incompatible metadata fails before acquisition, logout fences before image lookup', linux, async (t) => {
  const { store, login, faults, reference, engine } = await accounts(t);
  faults.extraEnv = true;
  await denied(login(), 'unavailable');
  assert.equal(engine.effects.length, 0);
  faults.extraEnv = false;
  await login();
  faults.imageMissing = true;
  await denied(store.withLease(reference, 'logout', sandboxRequest(), async () => assert.fail()), 'unavailable');
  faults.imageMissing = false;
  assert.equal((await store.inspect(reference)).state, 'signed_out');
  await denied(store.withLease(reference, 'work', sandboxRequest(), async () => assert.fail()), 'sign_in_required');
  await store.remove(reference);
  assert.equal(engine.volumes.size, 0);
});
