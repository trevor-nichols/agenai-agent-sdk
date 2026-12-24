// ------------------------------------------------------------------------------------------------
//                probe.test.mjs - Isolated synthetic native file replacement and layout refusals
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { withProbeVolume } from './probe-resources.mjs';
import { isolatedStore, linkedStore } from './probe.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'guest-login-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'account');
  const auth = join(store, 'auth.json');
  const lock = join(store, 'auth.json.lock');
  await mkdir(store, { mode: 0o700 });
  const guest = async (name) => {
    const home = join(root, name);
    await mkdir(home);
    await symlink(auth, join(home, 'auth.json'));
    return home;
  };
  const rotate = async () => {
    await writeFile(auth + '.tmp', 'synthetic', { flag: 'wx', mode: 0o600 });
    await rename(auth + '.tmp', auth);
  };
  return { root, store, auth, lock, guest, rotate };
}

test('two disposable homes see native atomic replacement without retaining history or trust', async (t) => {
  const { store, guest, rotate, lock } = await fixture(t);
  const first = await guest('A');
  assert.equal(await isolatedStore(store), false);
  await rotate();
  await writeFile(join(first, 'history'), 'task A');
  assert.equal(await linkedStore(first, store), true);
  await writeFile(lock, '', { mode: 0o600 });
  await rotate();
  await rm(first, { recursive: true });
  const second = await guest('B');
  assert.equal(await linkedStore(second, store), true);
  await assert.rejects(unlink(join(second, 'history')), { code: 'ENOENT' });
  await writeFile(join(store, 'workspace-trust'), 'unexpected');
  assert.equal(await linkedStore(second, store), false);
});

test('reject mixed, empty, broadly readable, aliased and redirected files', async (t) => {
  const { root, store, auth, rotate, lock, guest } = await fixture(t);
  await rotate();
  await chmod(store, 0o750);
  assert.equal(await isolatedStore(store), false);
  await chmod(store, 0o700);
  await chmod(auth, 0o644);
  assert.equal(await isolatedStore(store), false);
  await chmod(auth, 0o600);
  await writeFile(lock, 'unexpected', { mode: 0o600 });
  assert.equal(await isolatedStore(store), false);
  await unlink(lock);
  const other = join(root, 'other');
  await link(auth, other);
  assert.equal(await isolatedStore(store), false);
  await unlink(auth);
  await symlink(other, auth);
  assert.equal(await isolatedStore(store), false);
  await unlink(auth);
  await writeFile(auth, '', { mode: 0o600 });
  assert.equal(await isolatedStore(store), false);
  await rotate();
  const home = await guest('changed');
  await unlink(join(home, 'auth.json'));
  await symlink(other, join(home, 'auth.json'));
  assert.equal(await linkedStore(home, store), false);
});

test('blocked login permits only the empty owner-private native lock', async (t) => {
  const { store, lock, rotate } = await fixture(t);
  await writeFile(lock, 'unexpected', { mode: 0o600 });
  assert.equal(await isolatedStore(store, 'blocked'), false);
  await writeFile(lock, '');
  assert.equal(await isolatedStore(store, 'blocked'), true);
  await chmod(lock, 0o644);
  assert.equal(await isolatedStore(store, 'blocked'), false);
  await chmod(lock, 0o600);
  await rotate();
  assert.equal(await isolatedStore(store, 'blocked'), false);
});

test('a lost create response cleans only an exactly identified volume and reports the operation', () => {
  for (const observed of ['owner', 'mismatch', 'missing']) {
    let present = observed !== 'missing';
    let removed = false;
    const docker = (resource, command) => {
      if (resource === 'ps') return '';
      assert.equal(resource, 'volume');
      if (command === 'create') throw new Error('response lost');
      if (command === 'ls') return present ? 'fixture' : '';
      if (command === 'inspect') return observed;
      assert.equal(command, 'rm');
      removed = true;
      present = false;
      return 'fixture';
    };
    assert.throws(() => withProbeVolume({ docker, owner: 'owner', volume: 'fixture', label: 'fixture=owner' },
      () => assert.fail('never start after uncertain creation')), /Reconcile probe operation owner/u);
    assert.equal(removed, observed === 'owner');
  }
});
