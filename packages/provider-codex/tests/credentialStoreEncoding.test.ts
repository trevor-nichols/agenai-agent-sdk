// ------------------------------------------------------------------------------------------------
//                credentialStoreEncoding.test.ts - Each stored credential protected as its store writes it, as a tool printing the store shows - Dependencies: ambientCredentials, credentials, pluginServers
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { readCodexAmbientCredentials, readCodexCredentialStore } from '../src/node/ambientCredentials.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { readCodexPluginServers } from '../src/node/pluginServers.js';

import { publishedMessages } from './support/credentialReferenceSources.js';
import { layers } from './support/redactedLayerReplay.js';

const signal = () => AbortSignal.timeout(10_000);

for (const [path, json] of [
  ['.codex/auth.json', String.raw`{"OPENAI_API_KEY":"test-value-0000\u003ctext"}`],
  ['.aws/sso/cache/fixture.json', String.raw`{"accessToken":"test-value-0000\u003ctext"}`],
  ['.aws/login/cache/fixture.json', String.raw`{"accessToken":{"secretAccessKey":"test-value-0000\u003ctext"}}`],
] as const) {
  test(`${path} protects a JSON spelling while a twice-escaped example stays visible`, async (t) => {
    const root = await layers(t, { [path]: json });
    const env = { HOME: root, CODEX_HOME: join(root, '.codex') };
    const twice = String.raw`Usage: test-value-0000\\u003ctext in this example.`;

    assert.deepEqual(await publishedMessages({}, env, [
      'Decoded: test-value-0000<text here.', String.raw`Written: test-value-0000\u003ctext here.`, twice,
    ]), ['Decoded: [REDACTED] here.', 'Written: [REDACTED] here.', twice]);
  });
}

/** A throwaway HOME holding `files` as written (`{{HOME}}` filled), and the provider's display once it learned the stores there. */
async function home(t: TestContext, files: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-encoding-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), content.replaceAll('{{HOME}}', base));
  }
  await mkdir(join(base, '.codex'), { recursive: true });
  const codexHome = join(base, '.codex');
  const scope = { codexHome, env: { HOME: base, CODEX_HOME: codexHome, ...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, value.replaceAll('{{HOME}}', base)])) } };
  const config = { mcp_oauth_credentials_store: 'file', plugins: { 'censusplug@census-mkt': { enabled: true } } };
  const credentials = createCodexCredentialSet();
  const read = await readCodexAmbientCredentials(scope, config, undefined, signal());
  credentials.learnStored(read.values);
  credentials.learnStored(read.configured, undefined, [], 'configured');
  credentials.learnStored(read.documented, 1, [], 'configured');
  credentials.learnPluginServers(await readCodexPluginServers(codexHome, config, signal()));
  return credentials;
}

// ------------------------------------------------------------------------------------------------
//                The Standard Escape
// ------------------------------------------------------------------------------------------------

test("a service account key's private_key, printed as its file writes it with \\n, is replaced, and its client_email stays", async (t) => {
  const file = JSON.stringify({
    type: 'service_account', client_email: 'census@census.iam.gserviceaccount.com',
    private_key: '-----BEGIN PRIVATE KEY-----\ntest-value-0000-escaped-private-key-body\n-----END PRIVATE KEY-----\n',
  }, null, 2);
  const credentials = await home(t, { 'key.json': file }, { GOOGLE_APPLICATION_CREDENTIALS: '{{HOME}}/key.json' });
  const printed = credentials.replace(file);

  assert.equal(printed.includes('test-value-0000-escaped-private-key-body'), false);
  assert.equal(printed.includes('census@census.iam.gserviceaccount.com'), true);
});

test('an auth.json token holding a quote and a backslash, printed as the file escapes them, is replaced', async (t) => {
  const file = JSON.stringify({ OPENAI_API_KEY: 'test-value-0000-"quoted\\slashed"-key', auth_mode: 'apikey' });
  const credentials = await home(t, { '.codex/auth.json': file });

  assert.equal(credentials.replace(file).includes('test-value-0000'), false);
});

// ------------------------------------------------------------------------------------------------
//                The Form a Writer Chose
// ------------------------------------------------------------------------------------------------

for (const [store, path, text, ordinary] of [
  ['auth.json, written with \\/ and Go\'s \\u0026', '.codex/auth.json',
    '{"auth_mode":"chatgpt","tokens":{"access_token":"test-value-0000\\/auth\\u0026access","account_id":"census\\/account"}}', 'census\\/account'],
  ['.credentials.json, written with \\u escapes', '.codex/.credentials.json',
    '{"census":{"server_name":"census\\u002dserver","access_token":"test-value-0000\\u002doauth\\u002daccess"}}', 'census\\u002dserver'],
  ["gcloud's application default credentials, written by Python's json.dump with \\u00e9", '.config/gcloud/application_default_credentials.json',
    '{"type": "authorized_user", "client_id": "census\\u00e9client", "client_secret": "test-value-0000\\u00e9secret", "refresh_token": "test-value-0000\\u00e9refresh"}', 'census\\u00e9client'],
  ['an AWS SSO token cache, written by Go with \\u003c', '.aws/sso/cache/census.json',
    '{"startUrl":"https:\\/\\/census.awsapps.com\\/start","accessToken":"test-value-0000\\u003csso\\u003eaccess"}', 'https:\\/\\/census.awsapps.com\\/start'],
  ['environments.toml, written with \\u escapes', '.codex/environments.toml',
    '[[environments]]\nid = "census\\u002dremote"\nurl="wss://127.0.0.1:9"\nauth_bearer_token = "test-value-0000\\u002dbearer"\n', 'census\\u002dremote'],
  ["a plugin's .mcp.json, written with \\/", '.codex/plugins/cache/census-mkt/censusplug/1.0.0/.mcp.json',
    '{"mcpServers":{"census":{"url":"http:\\/\\/127.0.0.1:9\\/plugin","http_headers":{"x-api-key":"test-value-0000\\/plugin\\/key"}}}}', 'http:\\/\\/127.0.0.1:9\\/plugin'],
] as const) {
  test(`${store}: each credential printed as the file holds it is replaced, and an ordinary value stays`, async (t) => {
    const files: Record<string, string> = { [path]: text };
    if (path.includes('/plugins/')) files[path.replace('.mcp.json', '.codex-plugin/plugin.json')] = '{"name":"censusplug","version":"1.0.0"}';
    const credentials = await home(t, files);
    const printed = credentials.replace(text);

    assert.equal(printed.includes('test-value-0000'), false, printed);
    assert.equal(printed.includes(ordinary), true, printed);
  });
}

test("an external account's JSON subject token, written with \\/, is replaced on a line printed from its file", async (t) => {
  const [token, issuer] = ['  "census_token": "test-value-0000\\/subject\\/token",', '  "issuer": "census\\/issuer"'];
  const credentials = await home(t, {
    'subject.json': `{\n${token}\n${issuer}\n}\n`,
    'external.json': JSON.stringify({ type: 'external_account', credential_source: { file: '{{HOME}}/subject.json', format: { type: 'json', subject_token_field_name: 'census_token' } } }),
  }, { GOOGLE_APPLICATION_CREDENTIALS: '{{HOME}}/external.json' });

  assert.equal(credentials.replace(token).includes('test-value-0000'), false);
  assert.equal(credentials.replace(issuer), issuer);
});

test("a turn's re-read of auth.json learns each credential as the file holds it too", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-encoding-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await writeFile(join(base, 'auth.json'), '{"OPENAI_API_KEY":"test-value-0000\\/reread\\/key"}');
  const values = await readCodexCredentialStore({ path: join(base, 'auth.json'), kind: 'auth' }, signal());

  const credentials = createCodexCredentialSet();
  credentials.learnStored(values);
  assert.equal(credentials.replace(String.raw`Show test-value-0000/reread/key and test-value-0000\/reread\/key.`),
    'Show [REDACTED] and [REDACTED].');
});
