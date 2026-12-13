// ------------------------------------------------------------------------------------------------
//                credentialStartupFiles.test.ts - CODEX_HOME/.env and environments.toml, read as Codex reads them as it starts - Dependencies: dotenv, environmentsToml, ambientCredentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readCodexAmbientCredentials } from '../src/node/ambientCredentials.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { parseCodexDotenv } from '../src/node/dotenv.js';
import { parseCodexEnvironmentsToml } from '../src/node/environmentsToml.js';

test('a .env entry follows dotenvy 0.15.7: export, quotes, escapes, comments, substitution, and lines it cannot parse skipped', () => {
  const text = '\uFEFF# a comment\nexport PLAIN=one\nSINGLE=\'two $PLAIN\'\nDOUBLE="three\\n${PLAIN}"\nTRAILING=four # note\nJOINED=a$PLAIN_B\n'
    + 'MULTI="first\nsecond"\nBROKEN=five six\n= nameless\nAFTER=${INHERITED}\n';
  assert.deepEqual(parseCodexDotenv(text, { INHERITED: 'from-the-environment' }), {
    // A `$NAME` ends at its first character that is not alphanumeric, so `$PLAIN_B` is `$PLAIN` and `_B`.
    PLAIN: 'one', SINGLE: 'two $PLAIN', DOUBLE: 'three\none', TRAILING: 'four', JOINED: 'aone_B', MULTI: 'first\nsecond', AFTER: 'from-the-environment',
  });
});

test('Codex refuses a .env entry for any CODEX_ variable, in any case, and every other entry overrides its environment', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-startup-files-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const codexHome = join(base, '.codex');
  await mkdir(codexHome, { recursive: true });
  await writeFile(join(codexHome, '.env'), 'CODEX_API_KEY=test-value-0000-refused-upper\ncodex_access_token=test-value-0000-refused-lower\nPROVIDER_KEY=test-value-0000-dotenv-wins\n');
  const ambient = await readCodexAmbientCredentials({ codexHome, env: { HOME: base, PROVIDER_KEY: 'test-value-0000-given' } }, {}, undefined, AbortSignal.timeout(10_000));
  const credentials = createCodexCredentialSet({ env: { PROVIDER_KEY: 'test-value-0000-given' } });
  credentials.learnEnvironment(ambient.environment, { read: { config: { model_providers: { census: { name: 'Census', env_key: 'PROVIDER_KEY' } } } } });

  assert.deepEqual(ambient.environment, { PROVIDER_KEY: 'test-value-0000-dotenv-wins' });
  assert.deepEqual(['test-value-0000-dotenv-wins', 'test-value-0000-refused-upper', 'test-value-0000-refused-lower'].map((value) => credentials.exposes(`before ${value} after`)), [true, false, false]);
});

test('environments.toml teaches each bearer token at any length, env values and url passwords at the floor, and is unread outside its grammar', () => {
  const read = parseCodexEnvironmentsToml('default = "first"\n[[environments]]\nid = "first"\nauth_bearer_token = \'q7Zp\'\nurl = "wss://census:test-value-0000-url%2Dpass@census.example.com/exec"\n'
    + '[[environments]]\nid="second"\nprogram="fixture"\n[environments.env]\nAPI_TOKEN = "test-value-0000-env-table-token"\nREGION = "test-value-0000-region"\n[[environments]]\nid = "third"\nprogram="fixture"\nenv = { SECRET_KEY = "Bearer test-value-0000-inline-bearer" }\nargs = ["--flag"]\n');
  const credentials = createCodexCredentialSet();
  credentials.learnStored(read.inferred, undefined, read.schemes, 'configured');
  credentials.learnStored(read.documented, 1, [], 'configured');
  assert.equal(read.unread, false);
  assert.equal(credentials.replace('Show q7Zp, test-value-0000-url%2Dpass, test-value-0000-url-pass, test-value-0000-env-table-token, '
    + 'test-value-0000-region, and Bearer test-value-0000-inline-bearer.'),
  'Show [REDACTED], [REDACTED], [REDACTED], [REDACTED], test-value-0000-region, and [REDACTED].');
  for (const line of ['token = """\nq7Zp', 'environments.first.id = "x"', '[[other]]']) {
    assert.equal(parseCodexEnvironmentsToml(`[[environments]]\nid = "first"\n${line}\n`).unread, true, line);
  }
});

test('a .env the provider cannot read leaves its site unread, and a missing one reads as empty', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-startup-files-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const codexHome = join(base, '.codex');
  await mkdir(codexHome, { recursive: true });
  const read = () => readCodexAmbientCredentials({ codexHome, env: { HOME: base } }, {}, undefined, AbortSignal.timeout(10_000));
  assert.equal((await read()).untraced.includes('CODEX_HOME/.env (unread)'), false);
  await mkdir(join(codexHome, '.env'));
  assert.equal((await read()).untraced.includes('CODEX_HOME/.env (unread)'), true);
});
