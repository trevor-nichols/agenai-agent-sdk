// ------------------------------------------------------------------------------------------------
//                guest.test.mjs - Offline app-server subprocesses sharing only a synthetic account
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { isolatedStore, linkedStore } from './probe.mjs';

const peer = fileURLToPath(new URL('./fake-codex.mjs', import.meta.url));
const guard = fileURLToPath(new URL('../../execution-input/offline-guard.mjs', import.meta.url));
const permission = process.allowedNodeEnvironmentFlags.has('--permission') ? '--permission' : '--experimental-permission';
const argv = ['--no-daemon', '-c', 'cli_auth_credentials_store="file"', 'app-server', '--forced-login-method', 'chatgpt', '--stdio'];
const request = (id, method, params = {}) => ({ id, method, params });
const read = (id, refreshToken = false) => request(id, 'account/read', { refreshToken });
const login = request(3, 'account/login/start', { type: 'chatgptDeviceCode' });
const turn = request(6, 'turn/start', { threadId: 'fixture-thread', input: [{
  type: 'text', text: 'Reply with exactly OK. Do not use tools or modify any files.', text_elements: [],
}] });

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'codex-guest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = join(root, 'account');
  const target = join(store, 'auth.json');
  const home = join(root, 'home/sandbox');
  const codexHome = join(home, '.codex');
  const link = join(codexHome, 'auth.json');
  const cwd = join(root, 'workspace/work');
  const thread = request(4, 'thread/start', { cwd, ephemeral: true });
  const work = [read(2), read(3), thread, read(5), turn, read(7)];
  await mkdir(store, { mode: 0o700 });

  async function freshGuest({ task = false } = {}) {
    for (const path of [home, cwd]) await rm(path, { recursive: true, force: true });
    await mkdir(codexHome, { recursive: true, mode: 0o700 });
    await mkdir(cwd, { recursive: true, mode: 0o700 });
    await symlink(target, link);
    if (task) await writeFile(join(cwd, '.agenai-smoke'), t.name, { flag: 'wx', mode: 0o600 });
  }

  function run(frames, { env = {}, rejected = false } = {}) {
    const input = [request(1, 'initialize'), { method: 'initialized' }, ...frames]
      .map((frame) => JSON.stringify(frame) + '\n').join('');
    const child = spawnSync(process.execPath, [
      permission, '--allow-fs-read=' + root, '--allow-fs-write=' + root,
      '--allow-fs-read=' + peer, '--allow-fs-read=' + guard, '--import', guard, peer, ...argv,
    ], { cwd, input, encoding: 'utf8', timeout: 5000, maxBuffer: 65536, env: { HOME: home, CODEX_HOME: codexHome, ...env } });
    assert.ifError(child.error);
    assert.equal(child.status, rejected ? 1 : 0, child.stderr);
    if (rejected) {
      assert.match(child.stderr, /^Synthetic Codex guest contract failed\.$/mu);
      assert.doesNotMatch(child.stderr, /sensitive/u);
      assert.doesNotMatch(child.stdout, /item\/completed|turn\/completed|sensitive/u);
    }
    return child.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  }
  await freshGuest();
  return { store, target, link, codexHome, cwd, freshGuest, run, work, thread };
}

test('device login, A, rotation, B and logout use separate peers and one private synthetic account', async (t) => {
  const { store, target, link, codexHome, freshGuest, run, work } = await fixture(t);
  const [initialized, before, prompt, completed, after] = run([read(2), login, read(4), read(5)]);
  assert.equal(initialized.result.codexHome, codexHome);
  assert.equal(before.result.account, null);
  assert.equal(prompt.result.type, 'chatgptDeviceCode');
  assert.equal(completed.method, 'account/login/completed');
  assert.equal(completed.params.loginId, prompt.result.loginId);
  assert.equal(completed.params.success, true);
  assert.equal(after.result.account.type, 'chatgpt');
  assert.ok(after.result.userId && after.result.workspaceRouting.chatgptAccountId);
  assert.equal(await linkedStore(codexHome, store), true);

  async function task() {
    await freshGuest({ task: true });
    const frames = run(work);
    assert.deepEqual(frames[1].result, after.result);
    assert.deepEqual(frames.at(-1).result, after.result);
    assert.deepEqual(frames.filter((frame) => frame.method).map((frame) => frame.method), ['item/completed', 'turn/completed']);
    assert.equal(frames.find((frame) => frame.method === 'item/completed').params.item.text, 'OK');
    assert.equal(await linkedStore(codexHome, store), true);
  }
  await task();
  await freshGuest();
  const original = await lstat(target);
  const refreshed = run([read(2), read(3), read(4, true), read(5)]);
  assert.deepEqual(refreshed.at(-1).result, after.result);
  assert.notEqual((await lstat(target)).ino, original.ino);
  assert.equal(await linkedStore(codexHome, store), true);
  await task();

  await freshGuest();
  const signedOut = run([read(2), read(3), request(4, 'account/logout'), read(5)]);
  assert.deepEqual(signedOut.at(-1).result, before.result);
  await assert.rejects(lstat(link), { code: 'ENOENT' });
  assert.equal(await isolatedStore(store), true);
  await unlink(target);
  await freshGuest({ task: true });
  run(work, { rejected: true });
});

test('reject inherited keys, unsupported authentication and redirected or untrusted markers', async (t) => {
  const { target, link, freshGuest, run, work } = await fixture(t);
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY']) {
    run([read(2), login], { rejected: true, env: { [key]: 'sensitive' } });
  }
  run([read(2), request(3, 'account/login/start', { type: 'apiKey', apiKey: 'sensitive' })], { rejected: true });
  await assert.rejects(lstat(target), { code: 'ENOENT' });
  await freshGuest();
  await unlink(link);
  await symlink(target + '.other', link);
  run([read(2), login], { rejected: true });
  await assert.rejects(lstat(target + '.other'), { code: 'ENOENT' });
  await freshGuest();
  run([read(2), login]);
  await freshGuest({ task: true });
  await chmod(target, 0o644);
  run(work, { rejected: true });
  await freshGuest({ task: true });
  await chmod(target, 0o600);
  await writeFile(target, 'unrelated-account-only');
  run(work, { rejected: true });
});

test('work refuses stale homes, extra workspace files, replay and missing account rechecks', async (t) => {
  const { cwd, freshGuest, run, thread, work } = await fixture(t);
  run([read(2), login]);
  await freshGuest({ task: true });
  run(work);
  run(work, { rejected: true });
  for (const frames of [
    [read(2), thread, turn],
    [read(2), read(3), thread, turn],
    [read(2), read(3), thread, read(2), turn],
    [read(2), read(3), thread, read(5), request(6, 'turn/start', { ...turn.params, threadId: 'other-thread' })],
  ]) {
    await freshGuest({ task: true });
    run(frames, { rejected: true });
  }
  await freshGuest({ task: true });
  await writeFile(join(cwd, 'old-task'), 'stale');
  run(work, { rejected: true });
});
