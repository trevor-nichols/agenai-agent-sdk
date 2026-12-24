// ------------------------------------------------------------------------------------------------
//                accountVolume.test.ts - Account volume and helper ownership at the Unix HTTP boundary
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, link, mkdtemp, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { DockerEngine } from '../src/engine/client.js';
import {
  assertNoAttachments, cleanupVolumeCheck, createVolume, inspectVolume, removeVolume, runVolumeCheck, verifyVolume,
} from '../src/node/accounts/volume.js';
import { withJournal } from '../src/node/accounts/journal.js';
import { cleanCheck } from '../src/node/accounts/lease.js';
import { volumeCheckPolicy } from '../src/node/accounts/volumePolicy.js';
import { parseDockerConfig } from '../src/policy/config.js';
import { digest } from '../src/recovery/identity.js';
import { DockerApi } from '../src/resources/api.js';
import { linux } from './fixtures/accounts.js';
import { engineFixture, imageDigest } from './fixtures/engine.js';
import type { FixtureOptions } from './fixtures/engine.js';

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const name = 'agenai-account-test';
  const faults = { attached: false, refuseHelperRemoval: false, exitCode: 0 };
  const engine = await engineFixture({ ...options, async handleRequest(request) {
    if (await options.handleRequest?.(request)) return true;
    const { method, path, response } = request;
    if (path === '/v1.52/containers/json') {
      const query = new URL(request.request.url ?? '/', 'http://fixture.invalid').searchParams;
      assert.equal(query.get('all'), 'true');
      assert.deepEqual(JSON.parse(query.get('filters') ?? '{}'), { volume: [name] });
      response.writeHead(200);
      response.end(JSON.stringify(faults.attached ? [{ State: 'exited' }] : []));
      return true;
    }
    if (path.endsWith('/wait') && method === 'POST') {
      const container = engine.containers.get(path.split('/')[3]);
      assert(container?.State.Running);
      Object.assign(container.State, { Running: false, Status: 'exited', ExitCode: faults.exitCode });
      response.writeHead(200);
      response.end(JSON.stringify({ StatusCode: faults.exitCode }));
      return true;
    }
    if (method === 'DELETE' && path.includes('/containers/') && faults.refuseHelperRemoval) {
      response.writeHead(204);
      response.end();
      return true;
    }
    return false;
  } });
  t.after(() => engine.close());
  const config = parseDockerConfig({ endpoint: engine.endpoint, namespace: 'unit-tests', imageDigest,
    spillDirectory: engine.spillDirectory, user: { uid: 65534, gid: 65534 } });
  const api = new DockerApi(new DockerEngine(config.endpoint.slice(7)), 2000);
  const volume = { config, api, name, binding: digest(randomUUID()), engine: 'daemon-unit-1' };
  return { engine, volume, faults };
}

test('volume identity binds daemon, private labels, creation time and mountpoint through removal', linux, async (t) => {
  const { engine, volume, faults } = await fixture(t, { failDeleteVolumeOnce: true });
  assert.equal(await inspectVolume(volume), undefined);
  const fingerprint = await createVolume(volume);
  const original = engine.volumes.get(volume.name);
  assert(original);
  assert.equal(await verifyVolume(volume, fingerprint), original.Mountpoint);
  await assert.rejects(createVolume(volume));
  await assert.rejects(inspectVolume({ ...volume, binding: digest('other generation') }));
  engine.setDaemonId('different');
  await assert.rejects(removeVolume(volume, fingerprint));
  engine.setDaemonId(volume.engine);
  for (const change of [{ Name: 'different' }, { CreatedAt: 'another time' }, { Driver: 'another' },
    { Scope: 'global' }, { Mountpoint: '/elsewhere' }, { Options: { type: 'bind' } }, { Labels: {} }]) {
    engine.volumes.set(volume.name, { ...original, ...change });
    await assert.rejects(removeVolume(volume, fingerprint));
  }
  engine.volumes.set(volume.name, original);
  faults.attached = true;
  await assert.rejects(assertNoAttachments(volume, fingerprint));
  await assert.rejects(removeVolume(volume, fingerprint));
  await assert.rejects(runVolumeCheck(volume, fingerprint, randomUUID(), 'empty', async () => {}));
  assert.deepEqual(engine.effects.map(({ method }) => method), ['POST']);
  faults.attached = false;
  await assert.rejects(removeVolume(volume, fingerprint));
  assert.equal(await inspectVolume(volume), fingerprint);
  await removeVolume(volume, fingerprint);
  await removeVolume(volume, fingerprint);
  assert.equal(engine.volumes.size, 0);
  assert.deepEqual(engine.effects.map(({ method }) => method), ['POST', 'DELETE', 'DELETE']);
});

test('volume deletion requires independent absence even after 204 or a lost response', linux, async (t) => {
  let loseResponse = false;
  const { engine, volume } = await fixture(t, { async handleRequest({ method, response }) {
    if (method !== 'DELETE') return false;
    if (loseResponse) {
      engine.volumes.clear();
      response.destroy();
    } else {
      response.writeHead(204);
      response.end();
    }
    return true;
  } });
  const fingerprint = await createVolume(volume);
  await assert.rejects(removeVolume(volume, fingerprint));
  loseResponse = true;
  await assert.rejects(removeVolume(volume, fingerprint));
  await removeVolume(volume, fingerprint);
  assert.equal(engine.effects.filter(({ method }) => method === 'DELETE').length, 2);
});

test('helpers are isolated, checkpointed before start, removed after exit, and never read archives or logs', linux, async (t) => {
  const { engine, volume, faults } = await fixture(t);
  const fingerprint = await createVolume(volume);
  for (const mode of ['initialize', 'empty', 'ready'] as const) {
    const initialize = mode === 'initialize';
    const operation = randomUUID();
    let identified: string | undefined;
    await runVolumeCheck(volume, fingerprint, operation, mode, async (id) => {
      identified = id;
      const container = engine.containers.get(id);
      assert(container);
      assert.equal(container.State.Status, 'created');
      assert.equal(container.Config.User, initialize ? '0:0' : '65534:65534');
      assert.equal(container.Config.NetworkDisabled, true);
      assert.equal(container.HostConfig.NetworkMode, 'none');
      assert.equal(container.HostConfig.ReadonlyRootfs, true);
      assert.deepEqual(container.HostConfig.Binds, []);
      assert.deepEqual(container.HostConfig.CapDrop, ['ALL']);
      assert.deepEqual(container.HostConfig.CapAdd, initialize ? ['CHOWN'] : []);
      assert.deepEqual(container.HostConfig.Mounts, [{ Type: 'volume', Source: volume.name, Target: '/account',
        ReadOnly: !initialize, VolumeOptions: { NoCopy: true } }]);
    });
    assert(identified);
    assert.equal(engine.containers.size, 0);
    await cleanupVolumeCheck(volume, fingerprint, operation, mode, identified);
    await assert.rejects(cleanupVolumeCheck(volume, fingerprint, operation, mode));
  }
  faults.exitCode = 1;
  await assert.rejects(runVolumeCheck(volume, fingerprint, randomUUID(), 'ready', async () => {}), /layout validation/u);
  assert.equal(engine.containers.size, 0);
  assert(!engine.requests.some(({ path }) => /archive|logs|attach|exec/u.test(path)));
});

test('unknown helper creation is rediscovered by operation for cleanup only', linux, async (t) => {
  const { engine, volume, faults } = await fixture(t, { beforeContainerReply: async () => 'drop' });
  const fingerprint = await createVolume(volume);
  const operation = randomUUID();
  faults.refuseHelperRemoval = true;
  let identified: string | undefined;
  await assert.rejects(runVolumeCheck(volume, fingerprint, operation, 'empty', async (id) => { identified = id; }));
  assert(identified);
  assert(engine.containers.has(identified));
  assert(!engine.effects.some(({ path }) => path.endsWith('/start')));
  faults.refuseHelperRemoval = false;
  await assert.rejects(cleanupVolumeCheck(volume, fingerprint, operation, 'ready', identified));
  await assert.rejects(cleanupVolumeCheck(volume, fingerprint, operation, 'empty', 'f'.repeat(64)));
  assert(engine.containers.has(identified));
  await cleanupVolumeCheck(volume, fingerprint, operation, 'empty');
  assert.equal(engine.containers.size, 0);
});

test('recovery checkpoints a rediscovered helper before a lost deletion acknowledgement', linux, async (t) => {
  let drop = false;
  const { engine, volume, faults } = await fixture(t, { async handleRequest({ path, method, response }) {
    if (drop && method === 'DELETE' && path.includes('/containers/')) {
      assert(engine.containers.delete(path.split('/')[3]));
      response.destroy();
      return true;
    }
    return false;
  } });
  const fingerprint = await createVolume(volume);
  const reference = randomUUID();
  const operation = randomUUID();
  faults.refuseHelperRemoval = true;
  await withJournal(engine.spillDirectory, volume.binding, reference, true, async (journal) => {
    await journal.save({ state: 'active', purpose: 'login', fingerprint, leaseId: randomUUID(), check: { operation, mode: 'empty' } });
    await assert.rejects(runVolumeCheck(volume, fingerprint, operation, 'empty', async () => { throw new Error('interrupted'); }));
  });
  const [id] = engine.containers.keys();
  assert(id);
  faults.refuseHelperRemoval = false;
  drop = true;
  await assert.rejects(withJournal(engine.spillDirectory, volume.binding, reference, false,
    (journal) => cleanCheck(journal, volume, fingerprint)));
  assert.equal(engine.containers.size, 0);
  const count = engine.effects.length;
  await withJournal(engine.spillDirectory, volume.binding, reference, false, async (journal) => {
    assert.equal(journal.current.check?.container, id);
    await cleanCheck(journal, volume, fingerprint);
    assert.equal(journal.current.check, undefined);
  });
  assert.equal(engine.effects.length, count);
});

test('create intents are recorded after safe prechecks and a failed checkpoint blocks dispatch', linux, async (t) => {
  const { engine, volume, faults } = await fixture(t);
  let attempts = 0;
  const fail = async () => {
    attempts += 1;
    throw new Error('disk full');
  };
  await assert.rejects(createVolume(volume, fail), /disk full/u);
  assert.equal(attempts, 1);
  assert.equal(engine.effects.length, 0);
  const fingerprint = await createVolume(volume);
  await assert.rejects(createVolume(volume, fail), /already exists/u);
  const check = () => runVolumeCheck(volume, fingerprint, randomUUID(), 'empty', async () => {}, fail);
  faults.attached = true;
  await assert.rejects(check(), /remains attached/u);
  assert.equal(attempts, 1);
  faults.attached = false;
  await assert.rejects(check(), /disk full/u);
  assert.equal(attempts, 2);
  assert.equal(engine.effects.length, 1);
});

test('failed identification leaves the unstarted helper discoverable until its ID can be saved', linux, async (t) => {
  const { engine, volume } = await fixture(t);
  const fingerprint = await createVolume(volume);
  const operation = randomUUID();
  const full = async () => { throw new Error('disk full'); };
  await assert.rejects(runVolumeCheck(volume, fingerprint, operation, 'empty', full), /disk full/u);
  await assert.rejects(cleanupVolumeCheck(volume, fingerprint, operation, 'empty', undefined, full), /disk full/u);
  assert(!engine.effects.some(({ path, method }) => path.endsWith('/start') || method === 'DELETE'));
  const [container] = engine.containers.values();
  assert.equal(container.State.Status, 'created');
  let persisted: string | undefined;
  await cleanupVolumeCheck(volume, fingerprint, operation, 'empty', undefined, async (id) => { persisted = id; });
  assert.equal(persisted, container.Id);
  assert.equal(engine.containers.size, 0);
});

test('substituted helper identity, mount or authority prevents start and deletion', linux, async (t) => {
  const { engine, volume } = await fixture(t);
  const fingerprint = await createVolume(volume);
  type Container = NonNullable<ReturnType<typeof engine.containers.get>>;
  const mutations: Array<(container: Container) => void> = [
    (c) => { c.Id = 'f'.repeat(64); },
    (c) => { c.Config.Labels = {}; },
    (c) => { c.Config.Cmd = ['other']; },
    (c) => { c.HostConfig.CapAdd = ['CHOWN']; },
    (c) => { c.HostConfig.Binds = ['/other']; },
    (c) => { c.HostConfig.NetworkMode = 'host'; },
    (c) => { c.Mounts.push(c.Mounts[0]); },
    (c) => {
      const mount = c.Mounts[0];
      assert(mount && typeof mount === 'object');
      Object.assign(mount, { Source: '/elsewhere' });
    },
    (c) => { c.HostConfig.Mounts = []; },
    () => engine.setDaemonId('replacement'),
    () => { engine.volumes.set(volume.name, {}); },
  ];
  for (const mutate of mutations) {
    const original = engine.volumes.get(volume.name);
    assert(original);
    await assert.rejects(runVolumeCheck(volume, fingerprint, randomUUID(), 'ready', async (id) => {
      const container = engine.containers.get(id);
      assert(container);
      mutate(container);
    }));
    assert.equal(engine.containers.size, 1);
    engine.containers.clear();
    engine.setDaemonId(volume.engine);
    engine.volumes.set(volume.name, original);
  }
  assert(!engine.effects.some(({ method, path }) => method === 'DELETE' || path.endsWith('/start')));
});

test('metadata checks allow only private, single-link auth files and reject malformed inventories', linux, async (t) => {
  const { engine, volume } = await fixture(t);
  const directory = await mkdtemp(join(engine.spillDirectory, 'guest-'));
  const { uid, gid } = await stat(directory);
  const auth = join(directory, 'auth.json');
  const lock = auth + '.lock';
  const run = (mode: 'empty' | 'ready', owner = `${uid}:${gid}`) => {
    const { body } = volumeCheckPolicy(volume, digest('fixture'), randomUUID(), mode);
    const args = [...body.Cmd];
    args[2] = args[2].replaceAll('/account', '.');
    args[5] = owner;
    const result = spawnSync(body.Entrypoint[0], args, { cwd: directory, env: { LC_ALL: 'C' } });
    assert.equal(result.stdout.length + result.stderr.length, 0);
    assert.equal(result.signal, null);
    return result.status === 0;
  };
  assert(run('empty'));
  assert(!run('ready'));
  assert(!run('empty', `${uid + 1}:${gid}`));
  await chmod(directory, 0o750);
  assert(!run('empty'));
  await chmod(directory, 0o700);
  await writeFile(auth, '', { mode: 0o600 });
  assert(!run('empty'));
  assert(!run('ready'));
  await writeFile(auth, 'fixture-marker');
  assert(run('ready'));
  await writeFile(lock, '', { mode: 0o600 });
  assert(run('ready'));
  await writeFile(lock, 'x');
  assert(!run('ready'));
  await unlink(lock);
  await symlink(auth, lock);
  assert(!run('ready'));
  await unlink(lock);
  await chmod(auth, 0o640);
  assert(!run('ready'));
  await chmod(auth, 0o600);
  for (const name of ['.extra', '..extra', 'other', 'z\n']) {
    const extra = join(directory, name);
    await writeFile(extra, '');
    assert(!run('ready'));
    await unlink(extra);
  }
  const external = join(engine.spillDirectory, 'external');
  await link(auth, external);
  assert(!run('ready'));
  await unlink(auth);
  await symlink(external, auth);
  assert(!run('ready'));
});
