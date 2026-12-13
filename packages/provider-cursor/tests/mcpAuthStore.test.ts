// ------------------------------------------------------------------------------------------------
//                mcpAuthStore.test.ts - Cursor's MCP OAuth store is learned whole at the floor
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { payload } from './support/mcpFixtures.js';
import { authDataDir, authStore, publishPastStore } from './support/mcpAuthStore.js';

const current = {
  github: {
    tokens: { access_token: 'test-value-0000-access-token', id_token: 'test-value-0000-identity-token', refresh_token: 'test-value-0000-refresh-token',
      token_type: 'Bearer-fixture', scope: 'repository-read' },
    clientInfo: { client_id: 'fixture-client-identifier', client_secret: 'test-value-0000-client-secret' },
  },
};
// The legacy layout holds tokens directly. This project is not the session's, and its short token stays ordinary.
const legacy = { linear: { access_token: 'test-value-0000-legacy-access', refresh_token: 'Short7x' } };
const secrets = ['test-value-0000-access-token', 'test-value-0000-identity-token', 'test-value-0000-refresh-token',
  'test-value-0000-client-secret', 'test-value-0000-legacy-access'];
const ordinary = ['Bearer-fixture', 'repository-read', 'fixture-client-identifier', 'Short7x'];

function setDataDir(t: TestContext, value: string | undefined) {
  const original = process.env.CURSOR_DATA_DIR;
  if (value === undefined) delete process.env.CURSOR_DATA_DIR;
  else process.env.CURSOR_DATA_DIR = value;
  t.after(() => { if (original === undefined) delete process.env.CURSOR_DATA_DIR; else process.env.CURSOR_DATA_DIR = original; });
}

test('every token and client secret in every project of Cursor\'s MCP OAuth store is protected', async (t) => {
  for (const location of ['home', 'CURSOR_DATA_DIR'] as const) await t.test(location, async (row) => {
    let dataDir = authDataDir();
    if (location === 'CURSOR_DATA_DIR') {
      dataDir = await mkdtemp(join(tmpdir(), 'cursor-data-'));
      setDataDir(row, dataDir);
      row.after(() => rm(dataDir, { recursive: true, force: true }));
    }
    await authStore(row, dataDir, 'session-project', JSON.stringify(current));
    await authStore(row, dataDir, 'unselected-project', JSON.stringify(legacy));
    const { text, warnings } = await publishPastStore([...secrets, ...ordinary].join(' '));
    assert.equal(text, payload([...secrets.map(() => '[REDACTED]'), ...ordinary].join(' ')));
    assert.deepEqual(warnings, []);
  });
});

test('Cursor\'s data directory is read as written, and ~/.cursor when it is unset', async (t) => {
  const token = 'test-value-0000-data-dir-token';
  for (const spelling of ['trailing whitespace', 'unset'] as const) await t.test(spelling, async (row) => {
    let dataDir = join(process.env.HOME!, '.cursor');
    if (spelling === 'unset') setDataDir(row, undefined);
    else {
      const base = await mkdtemp(join(tmpdir(), 'cursor-data-spelling-'));
      row.after(() => rm(base, { recursive: true, force: true }));
      dataDir = join(base, 'data ');
      setDataDir(row, dataDir);
    }
    await authStore(row, dataDir, 'spelled-project', JSON.stringify({ server: { tokens: { access_token: token } } }));
    const { text, warnings } = await publishPastStore(token);
    assert.equal(text, payload('[REDACTED]'));
    assert.deepEqual(warnings, []);
  });
});

test('the forms Cursor sends a stored secret in are protected', async (t) => {
  const refresh = 'test-value-0000+refresh/token=';
  const stored = { server: {
    tokens: { access_token: 'test-value-0000-access-token\n', token_type: 'Bearer', refresh_token: refresh },
    clientInfo: { client_id: 'fixture-client-identifier', client_secret: 'test-value-0000-client-secret',
      software_statement: 'test-value-0000-software-statement', client_name: 'Fixture client',
      redirect_uris: ['http://127.0.0.1/callback'] },
  } };
  await authStore(t, authDataDir(), 'request-forms', JSON.stringify(stored));
  // A trimmed bearer header, a form-encoded refresh body and client_secret_basic credentials.
  const basic = btoa('fixture-client-identifier:test-value-0000-client-secret');
  const sent = ['test-value-0000-access-token', 'refresh_token=' + new URLSearchParams([['', refresh]]).toString().slice(1),
    'Basic ' + basic, 'test-value-0000-software-statement', 'Fixture client'];
  assert.equal(sent[1], 'refresh_token=test-value-0000%2Brefresh%2Ftoken%3D');
  const { text, warnings } = await publishPastStore(sent.join(' | '));
  assert.equal(text, payload('[REDACTED] | refresh_token=[REDACTED] | Basic [REDACTED] | [REDACTED] | Fixture client'));
  assert.deepEqual(warnings, []);
});

test('a client record with an unparseable URL leaves the rest of its store learned', async (t) => {
  const id = 'fixture-client-identifier';
  const secret = 'test-value-0000-client-secret';
  const access = 'test-value-0000-access-token';
  const basic = btoa(id + ':' + secret);
  // Cursor's schema rejects a relative redirect URI and accepts an empty logo URI.
  for (const [label, fields, sent] of [
    ['relative redirect URI', { redirect_uris: ['/callback'] }, false],
    ['empty logo URI', { redirect_uris: ['http://127.0.0.1/callback'], logo_uri: '' }, true],
  ] as const) await t.test(label, async (row) => {
    const clientInfo = { client_id: id, client_secret: secret, ...fields };
    await authStore(row, authDataDir(), 'url-fields-' + label.split(' ')[0], JSON.stringify({
      server: { tokens: { access_token: access, token_type: 'Bearer' }, clientInfo },
    }));
    const { text, warnings } = await publishPastStore([access, secret, basic].join(' | '));
    assert.equal(text, payload(['[REDACTED]', '[REDACTED]', sent ? '[REDACTED]' : basic].join(' | ')));
    assert.deepEqual(warnings, []);
  });
});

test('a store Cursor parses as an array is learned entry by entry', async (t) => {
  const refresh = 'test-value-0000+refresh/token=';
  const client = { client_id: 'fixture-client-identifier', client_secret: 'test-value-0000-client-secret',
    redirect_uris: ['http://127.0.0.1/callback'] };
  await authStore(t, authDataDir(), 'array-store', JSON.stringify([{
    tokens: { access_token: 'test-value-0000-access-token', token_type: 'Bearer', refresh_token: refresh }, clientInfo: client,
  }]));
  const sent = ['refresh_token=' + new URLSearchParams([['', refresh]]).toString().slice(1),
    'Basic ' + btoa(client.client_id + ':' + client.client_secret), client.client_id];
  const { text, warnings } = await publishPastStore(sent.join(' | '));
  assert.equal(text, payload('refresh_token=[REDACTED] | Basic [REDACTED] | ' + client.client_id));
  assert.deepEqual(warnings, []);
});

test('an unreadable MCP OAuth store reports incomplete discovery and keeps the other projects protected', async (t) => {
  const dataDir = authDataDir();
  await authStore(t, dataDir, 'broken-project', '{"github": {"tokens": ');
  await authStore(t, dataDir, 'readable-project', JSON.stringify(current));
  const { text, warnings } = await publishPastStore('test-value-0000-access-token fixture-client-identifier');
  assert.equal(text, payload('[REDACTED] fixture-client-identifier'));
  assert.deepEqual(warnings, ['cursor_credential_discovery_timeout']);
});
