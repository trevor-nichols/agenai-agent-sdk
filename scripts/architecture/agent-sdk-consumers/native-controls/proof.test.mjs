// ------------------------------------------------------------------------------------------------
//                proof.test.mjs - Focused proof refusals without package installs or credentials
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digest, filename, inspectArchives, inventory, sdk, version } from './integrity.mjs';
import { runNativeControlsConsumer, verifyInstallLock } from './proof.mjs';
import { checkCases, checkGrokIdentityProof, peers, scriptedScope, verifyNativeControlsProof } from './verify.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-sdk-proof-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'packs'));
  const family = [...sdk, ...['agent-history', 'agent-orchestration', 'provider-acp', 'acp-registry', 'provider-opencode',
    'sandbox', 'sandbox-docker'].map(name => '@agen-ai/' + name)];
  // Distinct dummy bytes are enough to test the pre-install identity gate. Never pack or run these.
  const packages = [];
  for (const name of family) {
    await writeFile(join(root, 'packs', filename(name)), name);
    packages.push({ name, version, sha256: digest(name) });
  }
  return { root, packages };
}

test('native-controls rejects partial, linked and non-focused proof roots', async t => {
  const { root } = await fixture(t);
  await writeFile(join(root, 'native-controls.pending'), '{}');
  await assert.rejects(verifyNativeControlsProof(root), { code: 'ENOENT' });
  await symlink(root, join(root, 'alias'));
  await assert.rejects(verifyNativeControlsProof(join(root, 'alias')), /physical absolute/u);
  const report = join(root, 'native-controls.json');
  await writeFile(report, JSON.stringify({ status: 'complete', profile: 'full' }));
  await assert.rejects(verifyNativeControlsProof(root));
  await writeFile(report, JSON.stringify({ status: 'failed', profile: 'native-controls' }));
  await assert.rejects(verifyNativeControlsProof(root));
  await rm(report);
  await symlink(join(root, 'native-controls.pending'), report);
  await assert.rejects(verifyNativeControlsProof(root), /regular file/u);
});

test('native-controls binds all 17 identities before invoking the installer', async t => {
  const { root, packages } = await fixture(t);
  const initial = await inspectArchives(root, packages);
  assert.equal(initial.trim().split('\n').length, 17);
  assert.equal(await inspectArchives(root, packages.toReversed()), initial);
  await assert.rejects(inspectArchives(root, packages.slice(1)), /inventory/u);
  await assert.rejects(inspectArchives(root, [packages[1], ...packages.slice(1)]), /inventory/u);
  await assert.rejects(inspectArchives(root, [{ ...packages[0], version: '0.5.4' }, ...packages.slice(1)]), /identity/u);
  const archive = join(root, 'packs', filename(packages[0].name));
  await writeFile(archive, 'changed');
  let called = false;
  await assert.rejects(runNativeControlsConsumer({
    repoRoot: import.meta.dirname, tempRoot: root, packages, artifacts: [], run() { called = true; },
  }), /identity/u);
  assert.equal(called, false);
  await rm(archive);
  await assert.rejects(inspectArchives(root, packages), /inventory/u);
});

test('native-controls excludes registry SDK resolution and stale local archive integrity', async t => {
  const { root } = await fixture(t);
  const dependencies = {};
  const lock = { lockfileVersion: '9.0', importers: { '.': { dependencies } }, packages: {} };
  for (const name of sdk) {
    const tarball = 'file:../packs/' + filename(name);
    dependencies[name] = { version: tarball + '(zod@4.4.3)' };
    const integrity = 'sha512-' + createHash('sha512').update(name).digest('base64');
    lock.packages[name + '@' + tarball] = { version, resolution: { tarball, integrity } };
  }
  const check = async () => {
    await writeFile(join(root, 'pnpm-lock.yaml'), JSON.stringify(lock));
    await verifyInstallLock(root, root);
  };
  await check();
  const key = sdk[0] + '@' + version;
  lock.packages[key] = {};
  await assert.rejects(check(), /local archive selector/u);
  delete lock.packages[key];
  dependencies[sdk[0]].version = version;
  await assert.rejects(check(), /local archive/u);
  dependencies[sdk[0]].version = 'file:../packs/' + filename(sdk[0]);
  Object.values(lock.packages)[0].resolution.integrity = 'changed';
  await assert.rejects(check());
});

test('native-controls fingerprints transitive files and rejects borrowed modules', async t => {
  const { root } = await fixture(t);
  const modules = join(root, 'node_modules');
  for (const name of sdk) {
    const directory = join(modules, '.pnpm', filename(name), 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'package.json'), JSON.stringify({ name, version }));
  }
  const before = await inventory(modules);
  await writeFile(join(modules, '.pnpm', 'added.js'), 'changed');
  assert.notEqual((await inventory(modules)).sha256, before.sha256);
  await symlink(join(root, 'packs'), join(modules, 'vendor'));
  await assert.rejects(inventory(modules), /escapes/u);
});

test('native-controls requires distinct floor, scripted and offline replay results', () => {
  const result = { cases: ['native-controls-floor-defaults'] };
  assert.deepEqual(checkCases('floor', result), result.cases);
  assert.throws(() => checkCases('latest', result));
  assert.throws(() => checkCases('replay', { cases: ['native-controls-replay'] }));
  const cases = ['defaults', 'versions', 'v1', 'codex', 'cursor', 'claude-code', 'grok-build', 'examples',
    'direct-codex', 'direct-cursor', 'direct-claude-code', 'direct-grok-build'].map(id => 'native-controls-' + id);
  assert.deepEqual(checkCases('latest', { cases }), cases);
  for (const name of cases.filter(id => id.includes('-direct-'))) {
    assert.throws(() => checkCases('latest', { cases: cases.filter(id => id !== name) }));
  }
});

test('native-controls keeps Cursor fixture scope separate from a refused runtime', () => {
  const provider = 'cursor_sdk';
  const runtime = { route: 'api_key', version: peers.latest['@cursor/sdk'] };
  const refused = Object.freeze({ provider, send: 'refused' });
  const group = { refused, completed: { provider, runtime } };
  assert.deepEqual(scriptedScope(group, 'refused'), { route: null, version: null, fixtureScope: runtime });
  assert.deepEqual(scriptedScope(group, 'completed'), runtime);
  assert.equal(Object.hasOwn(refused, 'runtime'), false);
  assert.throws(() => scriptedScope({ ...group, refused: { ...refused, provider: 'codex' } }, 'refused'));
  assert.throws(() => scriptedScope({ ...group, other: refused }, 'other'));
});

test('native-controls requires separate reserved and provider-assigned Grok evidence', () => {
  const completed = { fields: [{ field: 'reservationId', selected: 'reserved' }], ids: { sessionId: 'reserved' } };
  const assigned = {
    runtime: { route: 'api-key' }, send: 'settled', terminal: 'completed', cleanup: 'confirmed', ids: { sessionId: 'assigned' },
    fields: [{ field: 'sessionIdentity', selected: 'provider-assigned', required: true, outcome: 'matched' }],
    observations: [{
      kind: 'reported', field: 'sessionIdentity', value: 'provider-assigned', timing: 'before_input', source: '_x.ai/sessions/list',
    }],
  };
  checkGrokIdentityProof({ completed, assigned });
  assert.throws(() => checkGrokIdentityProof({ completed }), /Missing provider-assigned/u);
  for (const change of [
    { ids: completed.ids }, { cleanup: 'owed' }, { fields: [] }, { observations: [] },
    { observations: [...assigned.observations, { kind: 'sent', field: 'reservationId' }] },
  ]) assert.throws(() => checkGrokIdentityProof({ completed, assigned: { ...assigned, ...change } }));
});
