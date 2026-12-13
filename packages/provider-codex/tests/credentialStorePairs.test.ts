// ------------------------------------------------------------------------------------------------
//                credentialStorePairs.test.ts - D56 uses learned scheme ranges and ignores coincidental credential suffixes - Dependencies: credentials, environmentsToml, ambientCredentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readCodexAmbientCredentials } from '../src/node/ambientCredentials.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { storedFixtureValues } from './support/credentialStoredValues.js';
import { parseCodexEnvironmentsToml } from '../src/node/environmentsToml.js';
import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, playTurns, streams } from './support/displayScriptedTurns.js';

const R = '[REDACTED]';
const toml = (env: string) => parseCodexEnvironmentsToml(`[[environments]]\nid = "dev"\nprogram="fixture"\n[environments.env]\n${env}\n`);
/** At a view's end a value that is no scheme value needs half of itself: its half is replaced. */
const halfOf = (value: string) => value.slice(0, Math.ceil(value.length / 2));

test("a store value ending with another store value is no scheme value: a view's end still needs half of it", () => {
  const layouts = [
    ['DB_PASSWORD = "tv-0000-alpha bravo-charlie"\nREPLICA_PASSWORD = "bravo-charlie"', 'tv-0000-alpha bravo-charlie'],
    ['AUTH_LEVEL = "1"\nDB_PASSWORD = "tv-0000-river otter 1"', 'tv-0000-river otter 1'],
    ['AUTH_TOKEN = "Bearer tv-0000-sixteen0-token"\nLEGACY_SECRET = "legacy tv-0000-sixteen0-token"', 'legacy tv-0000-sixteen0-token'],
  ] as const;
  const shown = layouts.map(([env, value]) => {
    const read = toml(env);
    const set = createCodexCredentialSet();
    set.learnStored(read.inferred, undefined, read.schemes, 'configured');
    return set.replace(`note: ${halfOf(value)}`);
  });
  assert.deepEqual(shown, layouts.map(() => `note: ${R}`));
});

test("a declared value equal to such a store value, and a passphrase ending with another store's key, keep half of themselves", async (t) => {
  const declared = 'tv-0000-alpha bravo-charlie';
  const read = toml('DB_PASSWORD = "tv-0000-alpha bravo-charlie"\nREPLICA_PASSWORD = "bravo-charlie"');
  const set = createCodexCredentialSet({ extraSecretValues: [declared] });
  set.learnStored(read.inferred, undefined, read.schemes, 'configured');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-pairs-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const codexHome = join(base, '.codex');
  await mkdir(codexHome, { recursive: true });
  const key = 'tv-0000-auth-json-key-0001';
  const passphrase = `violet tornado ${key}`;
  await writeFile(join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
  await writeFile(join(codexHome, 'environments.toml'), `[[environments]]\nid = "dev"\nprogram="fixture"\n[environments.env]\nBACKUP_PASSPHRASE = "${passphrase}"\n`);
  const ambient = await readCodexAmbientCredentials({ codexHome, env: { HOME: base, CODEX_HOME: codexHome } }, {}, undefined, AbortSignal.timeout(10_000));
  const stores = createCodexCredentialSet();
  stores.learnStored(ambient.values, undefined, ambient.schemes);
  stores.learnStored(ambient.configured, undefined, [], 'configured');
  assert.deepEqual([set.replace(`note: ${halfOf(declared)}`), stores.replace(`note: ${halfOf(passphrase)}`)], [`note: ${R}`, `note: ${R}`]);
});

test("a store value a header rule read a scheme in still counts only its token's half", () => {
  const read = toml('AUTH_TOKEN = "Digest tv-0007"');
  const set = createCodexCredentialSet();
  set.learnStored(read.inferred, undefined, read.schemes, 'configured');
  assert.deepEqual(['note: Digest tv-', 'note: Digest tv-0'].map((text) => set.replace(text)), ['note: Digest tv-', `note: ${R}`]);
});

test("through the driver, Codex's message ending inside an environments.toml password publishes none of its first half", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-pairs-driver-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, '.codex'), { recursive: true });
  await writeFile(join(base, '.codex', 'environments.toml'),
    '[[environments]]\nid = "dev"\nprogram="fixture"\n[environments.env]\nDB_PASSWORD = "tv-0000-alpha bravo-charlie"\nREPLICA_PASSWORD = "bravo-charlie"\n');
  const run = await replay({
    withoutCredentials: true, env: { HOME: base, CODEX_HOME: join(base, '.codex') }, policy: true, answers: { 'config/read': configRead(() => ({})) },
    turnsByPrompt: { first: messageTurn(['The database password begins tv-0000-al', 'pha bravo-']) },
  }, async (codex) => (await playTurns(codex, ['first'])).flat());
  assert.equal(Object.values(streams(run.published)).join(''), `The database password begins ${R}`);
});

test('an opaque first word uses the whole-value threshold in declared, inherited, stored and command argument credentials', () => {
  const value = 'Vendor 0123456789ABCDEF';
  const prefix = 'Vendor 01234';
  const declared = createCodexCredentialSet({ extraSecretValues: [value] });
  const environment = createCodexCredentialSet({ env: { CODEX_API_KEY: value } });
  const store = createCodexCredentialSet();
  store.learnStored(storedFixtureValues([value]));
  const argument = createCodexCredentialSet();
  argument.learnRedacted([{ key: 'redactedArgument', value, raw: [] }]);
  for (const credentials of [declared, environment, store, argument]) {
    assert.equal(credentials.replace(`Ends with ${prefix}`), 'Ends with [REDACTED]');
  }
});
