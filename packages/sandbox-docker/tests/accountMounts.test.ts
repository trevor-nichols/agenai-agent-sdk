// ------------------------------------------------------------------------------------------------
//                accountMounts.test.ts - Exclusive compute mounts, inspection and v3 cleanup binding
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { SandboxCleanupError, SandboxStartError, SandboxStateError, SandboxUnsupportedError, SandboxValidationError } from '@agen-ai/sandbox';
import { createConfiguredBackend } from '../src/backend.js';
import { DockerEngine } from '../src/engine/client.js';
import { createDockerSandboxBackend } from '../src/index.js';
import { parseDockerConfig } from '../src/policy/config.js';
import { configurationDigest, digest } from '../src/recovery/identity.js';
import { DockerApi } from '../src/resources/api.js';
import { linux } from './fixtures/accounts.js';
import { engineFixture, gate, imageDigest, sandboxRequest } from './fixtures/engine.js';
import { filesystemFixture } from './fixtures/filesystem.js';
import { exportFixtures, importFixtures } from './fixtures/trees.js';

type Fixture = Awaited<ReturnType<typeof engineFixture>>;
type Container = NonNullable<ReturnType<Fixture['containers']['get']>>;

const name = 'retained-account';
const binding = digest('generation-one');
const mountpoint = `/fixture/${name}`;
const account = { name, binding, async verify() { return mountpoint; } };

function options({ endpoint, spillDirectory }: Fixture) {
  return { endpoint, spillDirectory, namespace: 'unit-tests', imageDigest, user: { uid: 65534, gid: 65534 } };
}

function backend(fixture: Fixture, managed = account) {
  const config = parseDockerConfig(options(fixture));
  return createConfiguredBackend({ ...config, account: managed }, new DockerApi(new DockerEngine(config.endpoint.slice(7)), 5000));
}

function compute(fixture: Fixture): Container {
  const container = [...fixture.containers.values()].find((value) => value.Name.endsWith('-compute'));
  assert(container);
  return container;
}

function accountEntry(mounts: unknown, key: 'Target' | 'Destination'): object {
  assert(Array.isArray(mounts));
  const selected: unknown = mounts.find((value: unknown) => value && typeof value === 'object' && Reflect.get(value, key) === '/account');
  assert(selected && typeof selected === 'object');
  return selected;
}

test('public Docker options reject caller-supplied accounts, and internal attachment is Linux-only', async () => {
  const fixture = await engineFixture();
  try {
    const input = { ...options(fixture), account };
    assert.throws(() => createDockerSandboxBackend(input), SandboxValidationError);
    const desktop = parseDockerConfig({ ...options(fixture), profile: 'desktop-apple-virtualization-native-arm64' });
    const api = new DockerApi(new DockerEngine(fixture.endpoint.slice(7)), 5000);
    assert.throws(() => createConfiguredBackend({ ...desktop, account }, api), SandboxUnsupportedError);
    const config = parseDockerConfig(options(fixture));
    assert.equal(configurationDigest(config), digest({ profile: 'linux-x64', endpoint: config.endpoint,
      user: config.user, imageDigest, datasets: [] }));
    assert.deepEqual(fixture.requests, []);
  } finally { await fixture.close(); }
});

test('only compute receives the retained volume, with temporary home, separate workspace and read-only datasets', linux, async () => {
  const fixture = await engineFixture();
  fixture.volumes.set(name, { marker: 'synthetic' });
  const config = parseDockerConfig({ ...options(fixture),
    datasets: Array.from({ length: 32 }, (_, index) => ({ name: `dataset-${index}`, imageDigest })) });
  const api = new DockerApi(new DockerEngine(config.endpoint.slice(7)), 5000);
  let observedId: string | undefined;
  const driver = createConfiguredBackend({ ...config, account }, api, (owner) => { observedId = owner.id; });
  const reservation = driver.reserve(sandboxRequest(), { kind: 'in_process' });
  try {
    assert.equal(observedId, reservation.recoveryRecord.sandboxId);
    const sandbox = await reservation.start();
    const record = reservation.recoveryRecord;
    assert.deepEqual(record.resources.map(({ role }) => role), ['compute', 'storage', 'export']);
    for (const hidden of [name, binding, mountpoint]) assert(!JSON.stringify(record).includes(hidden));
    const workload = compute(fixture);
    assert.equal(workload.Mounts.length, 34);
    assert.deepEqual(accountEntry(workload.HostConfig.Mounts, 'Target'), {
      Type: 'volume', Source: name, Target: '/account', ReadOnly: false, VolumeOptions: { NoCopy: true },
    });
    assert.deepEqual(accountEntry(workload.Mounts, 'Destination'), {
      Type: 'volume', Name: name, Source: mountpoint, Destination: '/account', RW: true, Driver: 'local', Propagation: '',
    });
    assert(workload.HostConfig.Tmpfs && typeof workload.HostConfig.Tmpfs === 'object');
    assert.deepEqual(Object.keys(workload.HostConfig.Tmpfs).sort(), ['/home/sandbox', '/tmp']);
    const accessor = [...fixture.containers.values()].find((value) => value.Name.endsWith('-export'));
    assert(accessor);
    assert.equal(accessor.Mounts.length, 1);
    assert(!JSON.stringify(accessor).includes(name));
    const files = [{ path: 'report', bytes: Buffer.from('workspace'), executable: false }];
    await importFixtures(sandbox, files);
    await sandbox.stop();
    assert.deepEqual(await exportFixtures(sandbox, ['report']), files);
    for (const request of fixture.requests.filter(({ path }) => path.endsWith('/archive'))) {
      const path = new URL(request.target, 'http://fixture').searchParams.get('path');
      assert(path === '/workspace' || path?.startsWith('/workspace/'));
    }
    await reservation.destroy();
    assert.deepEqual([...fixture.volumes.keys()], [name]);
    assert.equal(fixture.containers.size, 0);
    assert.equal((await driver.reconcile(record)).kind, 'absent');
  } finally { await fixture.close(); }
});

test('the live filesystem helper receives only the disposable store and compute sees only its work subdirectory', linux, async () => {
  const fixture = await filesystemFixture();
  const config = parseDockerConfig({ ...options(fixture), filesystem: fixture.filesystem });
  const api = new DockerApi(new DockerEngine(config.endpoint.slice(7)), 5000);
  const driver = createConfiguredBackend({ ...config, account }, api);
  const reservation = driver.reserve({ policy: { ...sandboxRequest().policy, files: { kind: 'read_write' } } }, { kind: 'in_process' });
  try {
    const sandbox = await reservation.start();
    const storage = reservation.recoveryRecord.resources.find(({ role }) => role === 'storage');
    const helper = [...fixture.containers.values()].find((value) => value.Name.endsWith('-filesystem'));
    assert(helper && storage);
    assert.deepEqual(helper.HostConfig.Mounts, [
      { Type: 'volume', Source: storage.name, Target: '/store', ReadOnly: false, VolumeOptions: { NoCopy: false } },
    ]);
    const mounts = compute(fixture).HostConfig.Mounts;
    assert(Array.isArray(mounts));
    assert.equal(mounts.length, 2);
    assert.deepEqual(mounts[0], { Type: 'volume', Source: storage.name, Target: '/workspace/work',
      ReadOnly: false, VolumeOptions: { NoCopy: true, Subpath: 'work' } });
    assert.deepEqual(mounts[1], accountEntry(mounts, 'Target'));
    await sandbox.destroy();
    assert.deepEqual([fixture.containers.size, fixture.volumes.size], [0, 0]);
  } finally { await fixture.close(); }
});

test('a lost reply cannot authorize cleanup of a substituted account or a different generation', linux, async () => {
  const fixture = await engineFixture({ loseComputeReply: true });
  const driver = backend(fixture);
  const reservation = driver.reserve(sandboxRequest(), { kind: 'in_process' });
  try {
    await assert.rejects(reservation.start(), SandboxStartError);
    const record = reservation.recoveryRecord;
    assert.equal(record.resources.find(({ role }) => role === 'compute')?.identity.kind, 'creating');
    const before = fixture.effects.length;
    for (const alternate of [fixture.backend, backend(fixture, { ...account, name: 'other' }),
      backend(fixture, { ...account, binding: digest('generation-two') }),
      backend(fixture, { ...account, async verify() { throw new SandboxStateError('missing volume'); } })]) {
      assert.equal((await alternate.reconcile(record)).kind, 'conflict');
    }
    const workload = compute(fixture);
    const requested = accountEntry(workload.HostConfig.Mounts, 'Target');
    const effective = accountEntry(workload.Mounts, 'Destination');
    for (const [mount, changes] of [
      [requested, { Type: 'bind', Source: 'other', ReadOnly: true, Target: '/home/sandbox', VolumeOptions: { NoCopy: false } }],
      [effective, { Type: 'bind', Name: 'other', Source: '/other', Driver: 'other', RW: false, Destination: '/tmp', Propagation: 'rshared' }],
    ] as const) {
      for (const [key, value] of Object.entries(changes)) {
        const original: unknown = Reflect.get(mount, key);
        Reflect.set(mount, key, value);
        assert.equal((await driver.reconcile(record)).kind, 'conflict', key);
        Reflect.set(mount, key, original);
      }
    }
    workload.Mounts.push({ ...effective });
    assert.equal((await driver.reconcile(record)).kind, 'conflict');
    workload.Mounts.pop();
    assert.equal(fixture.effects.length, before);
    const result = await driver.reconcile(record);
    assert(result.kind === 'matched');
    await result.owner.destroy();
    assert.equal(fixture.containers.size, 0);
    assert.equal(fixture.volumes.size, 0);
    assert.equal(fixture.effects.filter(({ method }) => method === 'POST').length, 2);
  } finally { await fixture.close(); }
});

test('account verification gates dispatch after persistence, before start and after start', linux, async (t) => {
  for (const phase of ['create', 'start', 'running'] as const) await t.test(phase, async () => {
    const fixture = await engineFixture();
    let deny = true;
    const driver = backend(fixture, { ...account, async verify() {
      if (!deny) return mountpoint;
      const current = fixture.containers.size === 0 ? 'create' : compute(fixture).State.Running ? 'running'
        : fixture.uploadedArchives.length ? 'start' : 'created';
      if (phase === current) throw new SandboxStateError('account changed');
      return mountpoint;
    } });
    const reservation = driver.reserve(sandboxRequest(), { kind: 'in_process' });
    try {
      await assert.rejects(reservation.start(), SandboxStartError);
      assert.equal(fixture.containers.size, phase === 'create' ? 0 : 2);
      assert.equal(fixture.effects.some(({ path }) => path.endsWith('/start')), phase === 'running');
      deny = false;
      await reservation.destroy();
      assert.equal(fixture.containers.size, 0);
      assert.equal(fixture.volumes.size, 0);
    } finally { await fixture.close(); }
  });
});

test('cancellation during account verification closes admission before a late create can dispatch', linux, async () => {
  const fixture = await engineFixture();
  const entered = gate();
  const resume = gate();
  const driver = backend(fixture, { ...account, async verify() {
    entered.resolve();
    await resume.promise;
    return mountpoint;
  } });
  const reservation = driver.reserve(sandboxRequest(), { kind: 'in_process' });
  const controller = new AbortController();
  try {
    const startup = assert.rejects(reservation.start({ signal: controller.signal }), SandboxStartError);
    await entered.promise;
    controller.abort();
    resume.resolve();
    await startup;
    await reservation.destroy();
    assert.equal(fixture.effects.some(({ path }) => path.endsWith('/containers/create')), false);
    assert.equal(fixture.volumes.size, 0);
  } finally { resume.resolve(); await fixture.close(); }
});

test('foreign mounts block live cleanup and rediscovery of an unacknowledged export container', linux, async () => {
  const fixture = await engineFixture({ loseContainerReplyForRole: 'export' });
  const driver = backend(fixture);
  const reservation = driver.reserve(sandboxRequest(), { kind: 'in_process' });
  try {
    await assert.rejects(reservation.start(), SandboxStartError);
    const accessor = [...fixture.containers.values()].find((value) => value.Name.endsWith('-export'));
    assert(accessor);
    accessor.Mounts.push(accountEntry(compute(fixture).Mounts, 'Destination'));
    assert.equal((await driver.reconcile(reservation.recoveryRecord)).kind, 'conflict');
    await assert.rejects(reservation.destroy(), SandboxCleanupError);
    assert(fixture.containers.has(accessor.Id));
    accessor.Mounts.pop();
    await reservation.destroy();
    assert.equal(fixture.containers.size, 0);
  } finally { await fixture.close(); }
});
