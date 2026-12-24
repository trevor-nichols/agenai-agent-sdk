import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCatalog } from './run.mjs';

const cli = fileURLToPath(new URL('./run.mjs', import.meta.url));

test('the account catalog refuses live work before reading the old manifest or credentials', async () => {
  const result = await runCatalog({
    get manifestPath() { assert.fail('inspected a retired manifest'); },
    get credentialSource() { assert.fail('inspected a retired login selection'); },
  });
  assert.equal(result.status, 'unsupported');
  assert.equal(result.failure, 'guest_account_unavailable');
  assert.match(result.reason, /verified guest sign-in/u);
  assert.equal(result.modelTasks, 0);
});

test('empty home and inaccessible legacy login paths give the same bounded refusal without output files', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'catalog-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profile = join(home, '.grok');
  const sentinel = join(profile, 'auth.json');
  const args = [cli, '--manifest', sentinel, '--consumer', home, '--output', join(home, 'output')];
  const expected = await runCatalog();
  const check = (env) => {
    const result = spawnSync(process.execPath, args, { env: { HOME: home, ...env }, encoding: 'utf8', timeout: 5000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), expected);
  };
  check({});
  assert.deepEqual(await readdir(home), []);
  await mkdir(profile);
  await symlink('auth.json', sentinel); // Opening this self-reference would fail with ELOOP.
  check({});
  check({ GROK_HOME: profile });
  check({ GROK_AUTH_PATH: sentinel, XAI_API_KEY: 'synthetic-unused-api-key' });
  assert.deepEqual(await readdir(home), ['.grok']);
  assert.deepEqual(await readdir(profile), ['auth.json']);
});
