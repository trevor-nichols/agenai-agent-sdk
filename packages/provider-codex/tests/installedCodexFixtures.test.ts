// ------------------------------------------------------------------------------------------------
//                installedCodexFixtures.test.ts - Every test runs the installed Codex through one helper: file stores, no network - Dependencies: installedCodex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  installedCodexEnvironment,
  installedCodexHome,
  runInstalledCodex,
  spawnInstalledCodex,
  writeInstalledCodexConfig,
} from './support/installedCodex.js';

const TESTS = fileURLToPath(new URL('.', import.meta.url));
/** The paid live smokes run Codex with the developer's own login; the guard test runs a fake `codex` from a fixture PATH. */
const EXEMPT = new Set(['support/installedCodex.ts', 'homeGuard.test.ts']);
const LAUNCH = /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|run)\(\s*['"`]codex['"`]/u;

async function testFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'live') files.push(...await testFiles(path));
    } else if (/\.(?:ts|mjs)$/u.test(entry.name)) files.push(path);
  }
  return files;
}

test('no test launches the installed Codex except through the helper that pins its stores and blackholes its network', async () => {
  const offenders: string[] = [];
  for (const file of await testFiles(TESTS)) {
    const name = relative(TESTS, file);
    if (!EXEMPT.has(name) && LAUNCH.test(await readFile(file, 'utf8'))) offenders.push(name);
  }

  assert.deepEqual(offenders, []);
});

test("the helper's Codex reaches nothing beyond loopback, reads no instance metadata, and keeps both stores as files", async (t) => {
  const scope = await installedCodexHome('codex-fixture-check-');
  t.after(scope.dispose);
  // A caller's environment cannot move the home or reopen the network.
  const env = installedCodexEnvironment(scope.home, scope.codexHome, { CENSUS: 'test-value-0000', HOME: '/', CODEX_HOME: '/', HTTPS_PROXY: '',
    all_proxy: 'http://192.0.2.1:8080', NO_PROXY: '*', AWS_EC2_METADATA_DISABLED: 'false', PATH: '/' });

  assert.deepEqual(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'].map((name) => env[name]),
    Array(6).fill('http://127.0.0.1:9'));
  assert.deepEqual([env.NO_PROXY, env.no_proxy, env.AWS_EC2_METADATA_DISABLED, env.HOME, env.CODEX_HOME, env.PATH, env.CENSUS],
    ['127.0.0.1,localhost,::1', '127.0.0.1,localhost,::1', 'true', scope.home, scope.codexHome, process.env.PATH, 'test-value-0000']);
  await writeInstalledCodexConfig(scope.codexHome, '[features]\nremote_plugin = false\n');
  assert.equal(await readFile(join(scope.codexHome, 'config.toml'), 'utf8'),
    'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n[features]\nremote_plugin = false\n');
  await assert.rejects(writeInstalledCodexConfig(scope.codexHome, 'cli_auth_credentials_store = "keyring"\n'), /pinned file stores/u);
});

test('the helper refuses to launch Codex from a home whose config.toml does not pin both stores', async (t) => {
  const bare = await installedCodexHome('codex-fixture-bare-');
  t.after(bare.dispose);

  assert.throws(() => spawnInstalledCodex(['--version'], { ...bare, cwd: bare.work }), /both stores pinned/u);
  assert.throws(() => runInstalledCodex(['--version'], { ...bare, cwd: bare.work }), /both stores pinned/u);
});
