import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, playTurns, streams, stringsIn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { credentialAmbientCases } from './support/credentialAmbientCases.js';
import { ambientHome, type CensusSite } from './support/substitutionCensus.js';

const NOT_REREAD = 'codex_credential_stores_not_reread';
const STORES = credentialAmbientCases();
const store = (id: string) => STORES.find((entry) => entry.id === id)!;

test('a token Codex writes into auth.json between turns is replaced in the next turn', async () => {
  const site = STORES.find((entry) => entry.id === 'auth.json (file store)')!;
  const store = await ambientHome(site);
  const refreshed = 'test-value-0000-refreshed-access-token';
  try {
    const run = await replay({
      withoutCredentials: true, env: store.env, policy: true, answers: { 'config/read': configRead(() => store.config) },
      turnsByPrompt: { first: messageTurn(['First turn.']), second: messageTurn([`Second turn: ${refreshed}.`]) },
    }, async (codex) => (await playTurns(codex, ['first', 'second'], async () => {
      await writeFile(join(store.codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', tokens: { access_token: refreshed } }));
    })).flat());

    const shown = Object.values(streams(run.published)).join('');
    assert.deepEqual([shown.includes('Second turn: [REDACTED].'), shown.includes(refreshed)], [true, false], shown);
  } finally {
    await store.dispose();
  }
});

/** Two turns of a logged-in instance over `site`'s home, with `between` run after the first; what they published. */
async function refreshedTurns(site: CensusSite, second: string, between: (store: Awaited<ReturnType<typeof ambientHome>>) => Promise<void>) {
  const store = await ambientHome(site);
  try {
    const run = await replay({
      withoutCredentials: true, env: store.env, policy: true, answers: { 'config/read': configRead(() => store.config) },
      turnsByPrompt: { first: messageTurn(['First turn.']), second: messageTurn([second]) },
    }, async (codex) => (await playTurns(codex, ['first', 'second'], () => between(store))).flat());
    return { shown: Object.values(streams(run.published)).join(''), run };
  } finally {
    await store.dispose();
  }
}

test('Codex reads its workload identity token file again at each exchange, so a new token there is replaced in the next turn', async () => {
  const token = 'test-value-0000-rotated-identity-token';
  const { shown } = await refreshedTurns(store('OPENAI_IDENTITY_TOKEN_FILE'), `Second turn: ${token}.`,
    (home) => writeFile(join(home.home, 'identity.jwt'), `${token}\n`));

  assert.deepEqual([shown.includes('Second turn: [REDACTED].'), shown.includes(token)], [true, false], shown);
});

test('a remote plugin Codex caches between turns is replaced in the next turn', async () => {
  const key = 'test-value-0000-later-remote-key';
  const { shown } = await refreshedTurns(store('features.remote_plugin (cached bundles)'), `Second turn: ${key}.`, async (home) => {
    const root = join(home.codexHome, 'plugins', 'cache', 'workspace-directory', 'later', '1.0.0');
    await mkdir(join(root, '.codex-plugin'), { recursive: true });
    await writeFile(join(root, '.codex-plugin', 'plugin.json'), JSON.stringify({ name: 'later', version: '1.0.0' }));
    await writeFile(join(root, '.mcp.json'), JSON.stringify({ mcpServers: { later: { url: 'https://census.example.com/later', http_headers: { 'X-Api-Key': key } } } }));
  });

  assert.deepEqual([shown.includes('Second turn: [REDACTED].'), shown.includes(key)], [true, false], shown);
});

test('a store that cannot be read again before a turn gives a warning and a diagnostic, and the turn still runs', async () => {
  const { shown, run } = await refreshedTurns(store('auth.json (file store)'), 'Second turn ran.',
    (home) => writeFile(join(home.codexHome, 'auth.json'), '{ not json'));
  const warnings = run.published.flatMap((output) => {
    const event = (output as { kind?: string; event?: { type: string; payload: { code: string } } }).event;
    return event?.type === 'runtime.warning' ? [event.payload.code] : [];
  });

  assert.deepEqual([shown.includes('Second turn ran.'), warnings, stringsIn(run.callbacks).filter((value) => value === NOT_REREAD).length], [true, [NOT_REREAD], 1]);
});

test('a store read again with one file unread still replaces what it read in the next turn, and each turn warns', async () => {
  const secret = 'test-value-0000-aws-beside-unread-secret';
  const { shown, run } = await refreshedTurns(store('AWS chain with an unreadable entry'), `Second turn: ${secret}.`, (home) =>
    appendFile(join(home.home, '.aws', 'credentials'), `[later]\naws_access_key_id = test-value-0000-later-key-id\naws_secret_access_key = ${secret}\n`));
  const warnings = run.published.flatMap((output) => {
    const event = (output as { kind?: string; event?: { type: string; payload: { code: string } } }).event;
    return event?.type === 'runtime.warning' ? [event.payload.code] : [];
  });

  assert.deepEqual([shown.includes('Second turn: [REDACTED].'), shown.includes(secret), warnings], [true, false, [NOT_REREAD, NOT_REREAD]], shown);
});

test('a relative credential file is read from the working directory Codex runs in, as gcloud opens it', async () => {
  const token = 'test-value-0000-relative-adc-refresh';
  const run = await replay({
    withoutCredentials: true, env: { GOOGLE_APPLICATION_CREDENTIALS: 'adc.json' }, policy: true, answers: { 'config/read': configRead(() => ({})) },
    turnsByPrompt: { relative: messageTurn([`Relative: ${token}.`]) },
  }, async (codex) => {
    await writeFile(join(codex.workingDirectory, 'adc.json'), JSON.stringify({ type: 'authorized_user', client_id: 'census', client_secret: 'test-value-0000-relative-adc-secret', refresh_token: token }));
    return (await playTurn(codex, 'relative')).published;
  });

  assert.equal(Object.values(streams(run.published)).join(''), 'Relative: [REDACTED].');
});

test('a profile written to the AWS credentials file between turns is replaced in the next turn', async () => {
  const secret = 'test-value-0000-aws-later-profile-secret';
  const { shown } = await refreshedTurns(store('amazon-bedrock-runtime (default chain)'), `Second turn: ${secret}.`, (home) =>
    appendFile(join(home.home, '.aws', 'credentials'), `[later]\naws_access_key_id = test-value-0000-later-key-id\naws_secret_access_key = ${secret}\n`));

  assert.deepEqual([shown.includes('Second turn: [REDACTED].'), shown.includes(secret)], [true, false], shown);
});
