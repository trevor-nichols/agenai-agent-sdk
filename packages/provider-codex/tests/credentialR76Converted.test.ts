// ------------------------------------------------------------------------------------------------
//                credentialR76Converted.test.ts - What google-auth sends of a Google credential: repr, form and Basic spellings - Dependencies: credentialReferenceSources, redactedLayerReplay
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const marker = '[REDACTED]';
const messages = (values: readonly string[]) => values.map((value) => '<' + value + '>');
const workload = '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/test/providers/fixture';
const external = (fields: string) => `{"type":"external_account","audience":"${workload}","token_url":"http://127.0.0.1:9/token",`
  + `"subject_token_type":"urn:ietf:params:oauth:token-type:jwt",${fields}}`;

async function published(t: test.TestContext, account: (home: string) => string, probes: readonly string[], files: Record<string, string> = {}) {
  const home = await layers(t, { 'account.json': '', ...files });
  await writeFile(join(home, 'account.json'), account(home));
  const env = { HOME: home, CODEX_HOME: join(home, '.codex'), GOOGLE_APPLICATION_CREDENTIALS: join(home, 'account.json'),
    GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' };
  return publishedMessageBatch({}, env, messages(probes));
}

// google-auth urlencodes str() of a field, so a list or dict goes as its repr; printing the file shows it as written.
test('a list or dict in a Google credential field is learned as its repr and as the file writes it', async (t) => {
  const user = '{"type":"authorized_user","client_id":"fixture","client_secret":{"b":"test-value-0000-r76-dict","a":["\\u00e9\'"]},'
    + '"refresh_token":["test-value-0000-r76-list",12345678901234567890123]}';
  assert.deepEqual(await published(t, () => user, [
    "['test-value-0000-r76-list', 12345678901234567890123]", '["test-value-0000-r76-list",12345678901234567890123]',
    "{'b': 'test-value-0000-r76-dict', 'a': [\"é'\"]}", '{"b":"test-value-0000-r76-dict","a":["\\u00e9\'"]}',
  ]), messages([marker, marker, marker, marker]));
});

test('a subject token in a list is learned as its repr, its form spelling and as written', async (t) => {
  const subject = '{"token":["test-value-0000-r76 subject+/="]}';
  const repr = "['test-value-0000-r76 subject+/=']";
  assert.deepEqual(await published(t, (home) => external(`"credential_source":{"file":${JSON.stringify(join(home, 'subject.json'))},`
    + '"format":{"type":"json","subject_token_field_name":"token"}}'), [repr, encodeURIComponent(repr).replace(/%20/gu, '+').replace(/'/gu, '%27'),
    '["test-value-0000-r76 subject+/="]'], { 'subject.json': subject }), messages([marker, marker, marker]));
});

test('every subject token source learns its urlencode spelling', async (t) => {
  const token = 'test-value-0000-r76 form+/=';
  const form = 'test-value-0000-r76+form%2B%2F%3D';
  for (const [label, account, files] of [
    ['text file', (home: string) => external(`"credential_source":{"file":${JSON.stringify(join(home, 'subject.txt'))}}`), { 'subject.txt': token }],
    ['JSON field', (home: string) => external(`"credential_source":{"file":${JSON.stringify(join(home, 'subject.json'))},`
      + '"format":{"type":"json","subject_token_field_name":"t"}}'), { 'subject.json': JSON.stringify({ t: token }) }],
    ['executable cache', (home: string) => external(`"credential_source":{"executable":{"command":"fixture","output_file":${JSON.stringify(join(home, 'cache.json'))}}}`),
      { 'cache.json': JSON.stringify({ version: 1, success: true, expiration_time: 4102444800, token_type: 'urn:ietf:params:oauth:token-type:jwt', id_token: token }) }],
  ] as const) await t.test(label, async (t) => {
    assert.deepEqual(await published(t, account, [token, form], files), messages([marker, marker]));
  });
});

test("an external account's client ID and secret are learned as the Basic credential google-auth sends", async (t) => {
  const secret = 'test-value-0000-r76-client-secret';
  const basic = Buffer.from('fixture-client:' + secret).toString('base64');
  assert.deepEqual(await published(t, (home) => external(`"client_id":"fixture-client","client_secret":"${secret}",`
    + `"credential_source":{"file":${JSON.stringify(join(home, 'subject.txt'))}}`), [basic], { 'subject.txt': 'fixture' }), messages([marker]));
});

test('a workforce authorized-user client ID and secret mask the Basic credential google-auth sends', async (t) => {
  const secret = 'test-value-0000-workforce+/=';
  const client = 'fixture-workforce';
  const basic = Buffer.from(client + ':' + secret, 'utf8').toString('base64');
  const input = JSON.stringify({ type: 'external_account_authorized_user', audience: '//iam.googleapis.com/locations/global/workforcePools/fixture',
    token_url: 'https://sts.googleapis.com/v1/oauthtoken', client_id: client, client_secret: secret, refresh_token: 'test-value-0000-workforce-refresh' });
  assert.deepEqual(await published(t, () => input, [basic, client]), messages([marker, client]));
});

test('Google user-account forms keep the encoded refresh tokens and client secret private', async (t) => {
  const refresh = 'test-value-0000-google-refresh+/=';
  const secret = 'test-value-0000-google-client+/=';
  const refreshForm = 'test-value-0000-google-refresh%2B%2F%3D';
  const secretForm = 'test-value-0000-google-client%2B%2F%3D';
  const base = { client_id: 'fixture-public', client_secret: secret, refresh_token: refresh };
  assert.deepEqual(await published(t, () => JSON.stringify({ ...base, type: 'authorized_user' }), [refreshForm, secretForm, base.client_id]),
    messages([marker, marker, base.client_id]));
  assert.deepEqual(await published(t, () => JSON.stringify({ ...base, type: 'external_account_authorized_user',
    audience: '//iam.googleapis.com/locations/global/workforcePools/fixture', token_url: 'https://sts.googleapis.com/v1/oauthtoken' }),
  [refreshForm, secretForm, base.client_id]), messages([marker, secretForm, base.client_id]));
});

test('Google ADC protects its typed RAPT field and standalone google-auth JSON retains its fail-closed handling', async (t) => {
  const adc = { account: 'fixture@example.invalid', client_id: 'fixture-client', client_secret: 'test-value-0000-google-client',
    rapt_token: 'test-value-0000-typed-rapt', refresh_token: 'test-value-0000-typed-refresh', type: 'authorized_user',
    universe_domain: 'googleapis.com' };
  assert.deepEqual(await published(t, () => JSON.stringify(adc), [adc.rapt_token, adc.refresh_token, adc.client_id]),
    messages([marker, marker, adc.client_id]));

  const nestedRapt = 'test-value-0000-nested-rapt';
  assert.deepEqual(await published(t, () => JSON.stringify({ ...adc, rapt_token: [nestedRapt] }), [nestedRapt]), messages([marker]));

  // Credentials.to_json emits these fields without the type that gcloud adds to an ADC document.
  const untyped = { token: 'test-value-0000-google-access', refresh_token: adc.refresh_token, token_uri: 'https://oauth2.googleapis.com/token',
    client_id: adc.client_id, client_secret: adc.client_secret, scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    rapt_token: adc.rapt_token, universe_domain: adc.universe_domain, account: adc.account, expiry: '2040-01-01T00:00:00Z' };
  assert.deepEqual(await published(t, () => JSON.stringify(untyped), [untyped.token_uri, untyped.token, untyped.rapt_token]),
    messages([marker, marker, marker]));
});

test('controls: a float sent as its repr and written as its literal, and a refused record that teaches nothing', async (t) => {
  const float = '{"type":"authorized_user","client_id":"fixture","client_secret":"fixture","refresh_token":1.2345678900e10}';
  assert.deepEqual(await published(t, () => float, ['12345678900.0', '1.2345678900e10']), messages([marker, marker]));
  const refused = '{"type":"authorized_user","client_id":"fixture","refresh_token":["test-value-0000-r76-refused"]}';
  assert.deepEqual(await published(t, () => refused, ["['test-value-0000-r76-refused']"]), messages(["['test-value-0000-r76-refused']"]));
});
