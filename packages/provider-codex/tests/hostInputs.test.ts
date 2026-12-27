// ------------------------------------------------------------------------------------------------
//                hostInputs.test.ts - A replay reads no host path: each fixed host input the provider reads is the fixture's own - Dependencies: hostInputs, credentialDifferential, displayScriptedTurns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, open, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { CODEX_GKE_CREDENTIAL_BUNDLE } from '../src/node/googleCredentials.js';
import type { CodexProviderDiagnostic } from '../src/node/options.js';
import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, streams } from './support/displayScriptedTurns.js';
import { codexFixtureHostPath, codexHostReads, observeCodexReads } from './support/hostInputs.js';
import { playTurn } from './support/plantedTurns.js';

const ROLE = '/etc/codex/agents/census.toml';
const USER_LAYER = '/home/someone/.codex/config.toml';
const KEY_BODY = 'test-value-0000-gke-bundle-key';
const KEY = `-----BEGIN PRIVATE KEY-----\n${KEY_BODY}\n-----END PRIVATE KEY-----`;
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\ntest-value-0000-gke-bundle-chain\n-----END CERTIFICATE-----';

/** A turn publishing `text` under Codex's recorded configuration and `config`: what it streamed, and each reason any process gave for partial protection. */
async function published(text: string, config: object = {}) {
  const diagnostics = new Set<string>();
  const run = await replay({
    policy: true, answers: { 'config/read': configRead(() => config) }, onDiagnostic: (diagnostic: CodexProviderDiagnostic) => { diagnostics.add(diagnostic.reasonCode); },
    turnsByPrompt: { host: messageTurn([text]) },
  }, async (codex) => (await playTurn(codex, 'host')).published);
  return { streamed: Object.values(streams(run.published)).join(''), diagnostics: [...diagnostics] };
}

async function plant(t: TestContext, host: string, content: string) {
  const fixture = codexFixtureHostPath(host)!;
  await mkdir(dirname(fixture), { recursive: true });
  await writeFile(fixture, content);
  t.after(() => rm(fixture, { force: true }));
}

test('the read observer captures missing credentials and directory scans only within its operation', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'codex-reads-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const missing = join(home, 'auth.json');
  const seen: string[] = [];
  await observeCodexReads((api, path) => seen.push(`${api} ${path}`), async () => {
    await assert.rejects(open(missing), { code: 'ENOENT' });
    await readdir(home);
  });
  await readdir(home);
  assert.deepEqual(seen, [`fs.promises.open ${missing}`, `fs.promises.readdir ${home}`]);
});

test('a replay reads Codex\'s system folder and the GKE bundle as the fixture\'s own, ends its project search in the fixture, and reads no host path', async () => {
  const before = codexHostReads();
  assert.deepEqual(before, { requested: [], reached: [] });

  assert.deepEqual(await published('Host note: nothing configured.'), { streamed: 'Host note: nothing configured.', diagnostics: [] });
  assert.deepEqual(codexHostReads(), {
    requested: ['/etc/codex/agents', '/etc/codex/config.toml', '/etc/codex/managed_config.toml', '/etc/codex/requirements.toml', CODEX_GKE_CREDENTIAL_BUNDLE].sort(), reached: [],
  });
});

test('a replay with a Google provider looks for gcloud on its PATH, and reads a census credential file, in the fixture', async () => {
  const before = codexHostReads().requested;
  const vertex = { model_providers: { vertex: { name: 'Vertex', base_url: 'https://census.example.com/v1', credential_file: '/census/credential.json', project_id: 'census' } } };

  assert.equal((await published('Host note: a Vertex provider.', vertex)).streamed, 'Host note: a Vertex provider.');
  assert.deepEqual(codexHostReads(), {
    requested: [...new Set([...before, '/bin/gcloud', '/usr/bin/gcloud', '/census/credential.json'])].sort(), reached: [],
  });
});

test('what the fixture holds at each host input is what the provider reads there', async (t) => {
  await plant(t, ROLE, 'description = "Census role"\n');
  await plant(t, CODEX_GKE_CREDENTIAL_BUNDLE, `${CERTIFICATE}\n${KEY}\n`);
  const bundled = await published(`Host note: ${KEY}`);
  assert.equal(bundled.streamed.includes(KEY_BODY), false, bundled.streamed);

  // google-auth extracts the bundle's chain before its key, so a bundle without one teaches nothing, and says so.
  await plant(t, CODEX_GKE_CREDENTIAL_BUNDLE, `${KEY}\n`);
  const keyOnly = await published(`Host note: ${KEY}`);
  assert.equal(keyOnly.streamed, `Host note: ${KEY}`);
  assert.deepEqual(keyOnly.diagnostics, ['codex_configuration_credentials_untraced', 'codex_credential_stores_not_reread']);
  assert.deepEqual(codexHostReads().reached, []);
});

test('under /home only the homes the tests name are the fixture\'s: /home itself, where GitHub checks the repository out, is the host\'s', async (t) => {
  const link = join(await mkdtemp(join(tmpdir(), 'codex-host-home-')), 'home');
  t.after(() => rm(dirname(link), { recursive: true, force: true }));
  await symlink('/home', link);
  await plant(t, USER_LAYER, 'model = "census"\n');

  assert.equal(readFileSync(USER_LAYER, 'utf8'), 'model = "census"\n');
  assert.equal(realpathSync('/home'), realpathSync(link));
});
