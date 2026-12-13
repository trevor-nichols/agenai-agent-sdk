// ------------------------------------------------------------------------------------------------
//                credentialSweepReaders.test.ts - The stores the binary sweep found, read whole or reported unread - Dependencies: ambientCredentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { readCodexAmbientCredentials, readCodexCredentialStore } from '../src/node/ambientCredentials.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';

/** A throwaway HOME holding `files`, with CODEX_HOME inside it, and what the provider reads there. */
async function home(t: TestContext, files: Readonly<Record<string, unknown>>, env: Readonly<Record<string, string>> = {}, config: Record<string, unknown> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-sweep-readers-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const fill = (value: string) => value.replaceAll('{{HOME}}', base);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), fill(typeof content === 'string' ? content : JSON.stringify(content)));
  }
  await mkdir(join(base, '.codex'), { recursive: true });
  const scope = { codexHome: join(base, '.codex'), env: { HOME: base, CODEX_HOME: join(base, '.codex'), ...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, fill(value)])) } };
  return { base, read: () => readCodexAmbientCredentials(scope, JSON.parse(fill(JSON.stringify(config))) as Record<string, unknown>, undefined, AbortSignal.timeout(10_000)) };
}

test("gcloud's configurations and variables name an access token file and a credential file override, each read whole", async (t) => {
  const { read } = await home(t, {
    '.config/gcloud/configurations/config_default': '[auth]\naccess_token_file = {{HOME}}/configured-token\ncredential_file_override = {{HOME}}/override.json\n',
    'configured-token': 'test-value-0000-configured-access-token\n', 'variable-token': 'test-value-0000-variable-access-token\n',
    'override.json': { type: 'authorized_user', client_id: 'test-value-0000-override-client', client_secret: 'test-value-0000-override-secret', refresh_token: 'test-value-0000-override-refresh' },
  }, { CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: '{{HOME}}/variable-token' });
  const { values } = await read();

  assert.deepEqual(['test-value-0000-configured-access-token\n', 'test-value-0000-variable-access-token\n', 'test-value-0000-override-secret', 'test-value-0000-override-refresh', 'test-value-0000-override-client']
    .map((value) => values.map(({ text }) => text).includes(value)), [true, true, true, true, false]);
});

test("an external account user's stored token, and the key a default certificate config names, are learned with no provider naming them", async (t) => {
  const { read } = await home(t, {
    'user.json': { type: 'external_account_authorized_user', audience: '//iam.googleapis.com/census', client_id: 'test-value-0000-workforce-client', client_secret: 'test-value-0000-workforce-secret', refresh_token: 'test-value-0000-workforce-refresh', token: 'test-value-0000-workforce-token', token_url: 'https://census.example.com/token' },
    'certificates.json': { cert_configs: { workload: { cert_path: '{{HOME}}/client.pem', key_path: '{{HOME}}/client.key' } } },
    'client.pem': '-----BEGIN CERTIFICATE-----test-value-0000-public-----END CERTIFICATE-----',
    'client.key': '-----BEGIN PRIVATE KEY-----test-value-0000-default-mtls-key-----END PRIVATE KEY-----\n',
  }, { GOOGLE_APPLICATION_CREDENTIALS: '{{HOME}}/user.json', GOOGLE_API_CERTIFICATE_CONFIG: '{{HOME}}/certificates.json' });
  const { values } = await read();

  assert.deepEqual(['test-value-0000-workforce-token', 'test-value-0000-workforce-refresh', '-----BEGIN PRIVATE KEY-----test-value-0000-default-mtls-key-----END PRIVATE KEY-----\n']
    .map((value) => values.map(({ text }) => text).includes(value)), [true, true, true]);
});

test('a supported impersonated account source contributes its stored refresh token', async (t) => {
  const ordinary = 'test-value-0000-unselected-subject';
  const secret = 'test-value-0000-nested-refresh';
  const { read } = await home(t, {
    'gcp.json': {
      type: 'impersonated_service_account',
      service_account_impersonation_url: 'https://census.example.com/v1/projects/-/serviceAccounts/census@census.iam.gserviceaccount.com:generateAccessToken',
      source_credentials: {
        type: 'authorized_user', client_id: 'fixture', client_secret: 'test-value-0000-nested-secret', refresh_token: secret,
        credential_source: { file: '{{HOME}}/subject.jwt' },
      },
    },
    'subject.jwt': ordinary,
  }, { GOOGLE_APPLICATION_CREDENTIALS: '{{HOME}}/gcp.json' });
  const values = (await read()).values.map(({ text }) => text);
  assert.deepEqual([values.includes(secret), values.includes(ordinary)], [true, false]);
});

test('a Google file the provider cannot parse, or AWS caches it cannot read whole, leave those sites unread', async (t) => {
  const many = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`.aws/sso/cache/${String(index).padStart(4, '0')}.json`, { accessToken: `test-value-0000-sso-token-${index}` }]));
  const { read } = await home(t, { '.config/gcloud/application_default_credentials.json': '{ not json', ...many });
  const { untraced, values } = await read();

  assert.deepEqual([untraced.includes('model_providers.*.credential_file (unread)'), untraced.includes('model_providers.*.aws (unread)')], [true, true]);
  assert.deepEqual([values.map(({ text }) => text).includes('test-value-0000-sso-token-0'), values.map(({ text }) => text).includes('test-value-0000-sso-token-64')], [true, false]);
});

test('a cached remote plugin, which Codex may not load, keeps a short documented credential at the floor and a long one learned', async (t) => {
  const bundle = (name: string, secret: string) => ({
    [`.codex/plugins/cache/openai-curated-remote/${name}/1.0.0/.codex-plugin/plugin.json`]: { name, version: '1.0.0' },
    [`.codex/plugins/cache/openai-curated-remote/${name}/1.0.0/.mcp.json`]: { mcpServers: { [name]: { url: 'https://census.example.com/remote', oauth: { client_id: 'census-client', client_secret: secret } } } },
  });
  const { read } = await home(t, { ...bundle('short', 'q7Zp9x'), ...bundle('long', 'test-value-0000-remote-oauth-secret') });
  const credentials = createCodexCredentialSet({});
  credentials.learnPluginServers((await read()).remotePlugins!);

  assert.deepEqual(['q7Zp9x', 'test-value-0000-remote-oauth-secret'].map((value) => credentials.exposes(`before ${value} after`)), [false, true]);
});

test('the Google files and the gateway tokens are read again before each turn, so a rotated subject token is learned', async (t) => {
  const { base, read } = await home(t, {
    'gcp.json': { type: 'external_account', audience: '//iam.googleapis.com/census', subject_token_type: 'urn:ietf:params:oauth:token-type:id_token', token_url: 'https://census.example.com/token',
      credential_source: { executable: { command: 'census-token', output_file: '{{HOME}}/output.json' } } },
    'output.json': { version: 1, success: true, expiration_time: 4102444800, token_type: 'urn:ietf:params:oauth:token-type:id_token', id_token: 'test-value-0000-first-subject-token' },
  }, { GOOGLE_APPLICATION_CREDENTIALS: '{{HOME}}/gcp.json', GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' });
  const { stores } = await read();
  await writeFile(join(base, 'output.json'), JSON.stringify({ version: 1, success: true, expiration_time: 4102444800, token_type: 'urn:ietf:params:oauth:token-type:id_token', id_token: 'test-value-0000-rotated-subject-token' }));
  await mkdir(join(base, '.codex', 'secrets'), { recursive: true });
  await writeFile(join(base, '.codex', 'secrets', 'gateway_oauth.json'), JSON.stringify({ census: { access_token: 'test-value-0000-rotated-gateway-token' } }));
  const reread = (await Promise.all(stores.map((store) => readCodexCredentialStore(store, AbortSignal.timeout(10_000))))).flat();

  assert.deepEqual([reread.map(({ text }) => text).includes('test-value-0000-rotated-subject-token'), reread.map(({ text }) => text).includes('test-value-0000-rotated-gateway-token')], [true, true]);
});
