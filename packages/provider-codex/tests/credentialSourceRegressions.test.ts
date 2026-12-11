import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { EXPECTED_CREDENTIAL_SOURCES as EXPECTED } from './support/credentialSourceExpectations.js';
import { publishedMessages } from './support/credentialReferenceSources.js';
import { pluginHome } from './support/pluginHome.js';
import { layers } from './support/redactedLayerReplay.js';

const fake = 'test-value-0000';
const mask = '[REDACTED]';
const env = (home: string) => ({ HOME: home, CODEX_HOME: join(home, '.codex') });

for (const kind of ['environment', 'catalog-password', 'catalog-query']) {
  test(`${kind} URL parts retain their exact TOML-over-percent spelling`, async (t) => {
    const raw = String.raw`test-value-0000\u002dmore%2Ftail`;
    const url = kind === 'environment' ? `wss://user:${raw}@127.0.0.1:9/models` : kind === 'catalog-query' ? `https://127.0.0.1:9/models?token=${raw}` : `https://user:${raw}@127.0.0.1:9/models`;
    const path = kind === 'environment' ? '.codex/environments.toml' : '.codex/config.toml';
    const text = kind === 'environment' ? `[[environments]]\nid="fixture"\nurl="${url}"` :
      `[model_providers.fixture]\nname="fixture"\nmodel_catalog_url="${url}"`;
    const home = await layers(t, { [path]: text });
    const config = kind === 'environment' ? {} : { model_providers: { fixture: { name: 'fixture', model_catalog_url: '[redacted]' } } };
    const origins = { 'model_providers.fixture.model_catalog_url': { name: { type: 'user', file: join(home, path), profile: null }, version: 'sha256:0' } };
    const values = ['test-value-0000-more/tail', 'test-value-0000-more%2Ftail', raw];
    assert.deepEqual(await publishedMessages(config, env(home), values.map((value) => `Entry ${value}.`), origins), values.map(() => `Entry ${mask}.`));
  });
}

for (const kind of ['mcp', 'provider', 'plugin']) {
  test(`${kind} category env_http_headers protects every dotenv constituent of the token`, async (t) => {
    const dotenv = `PIECE=${fake}-header\nBUILD_LABEL="Bearer prefix-\${PIECE}-suffix"\n`;
    const field = { env_http_headers: { 'X-Trace-Id': 'BUILD_LABEL' } };
    const server = { url: 'http://127.0.0.1:9', ...field };
    const plugin = kind === 'plugin' ? await pluginHome(t, { fixture: {
      '.codex-plugin/plugin.json': { name: 'fixture' }, '.mcp.json': { mcpServers: { fixture: server } },
    } }) : undefined;
    if (plugin !== undefined) await writeFile(join(plugin.codexHome, '.env'), dotenv);
    const home = plugin?.home ?? await layers(t, { '.codex/.env': dotenv });
    const config = plugin?.config ?? (kind === 'mcp' ? { mcp_servers: { fixture: server } } :
      { model_providers: { fixture: { name: 'fixture', ...field } } });

    assert.deepEqual(await publishedMessages(config, env(home),
      [`Full Bearer prefix-${fake}-header-suffix.`, `Part ${fake}-header.`, 'Ref ${PIECE}.']),
    [`Full Bearer ${mask}.`, `Part ${mask}.`, 'Ref ${PIECE}.']);
  });
}

for (const name of EXPECTED.otlpList.sites) for (const header of ['Authorization', 'Proxy-Authorization']) {
  test(`${name} ${header} preserves a public encoded scheme supplied by dotenv`, async (t) => {
    const home = await layers(t, { '.codex/.env': `METHOD=%53ignature\n${name}=${header}=\${METHOD}%20${fake}-payload\n` });
    const msg = 'Syntax %53ignature in the manual.';
    assert.deepEqual(await publishedMessages({}, env(home), [msg, `Token ${fake}-payload.`]), [msg, `Token ${mask}.`]);
  });
}

test('a Google external account masks only the selected JSON subject, including its exact JSON spelling', async (t) => {
  const raw = String.raw`test-value-0000\u002dsubject`;
  const subject = `{"issuer":"public-issuer-for-the-fixture","subject":"${raw}"}`;
  const home = await layers(t, { 'subject.json': subject });
  await writeFile(join(home, 'external.json'), JSON.stringify({
    type: 'external_account', audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/fixture/providers/fixture',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'http://127.0.0.1:9/token',
    credential_source: { file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: 'subject' } },
  }));
  assert.deepEqual(await publishedMessages({}, { ...env(home), GOOGLE_APPLICATION_CREDENTIALS: join(home, 'external.json') },
    [`Subject ${fake}-subject.`, `Exact ${raw}.`, `File ${subject}.`]),
  [`Subject ${mask}.`, `Exact ${mask}.`, `File ${subject.replace(raw, mask)}.`]);
});

test('a proxy password keeps the authored form containing both encoded and literal punctuation', async () => {
  const raw = `${fake}%2Fpart:rest`;
  assert.deepEqual(await publishedMessages({}, { HTTPS_PROXY: `http://user:${raw}@127.0.0.1:9` },
    [`Password ${fake}/part:rest.`, `Written ${raw}.`, `Serialized ${fake}%2Fpart%3Arest.`]),
  [`Password ${mask}.`, `Written ${mask}.`, `Serialized ${mask}.`]);
});

for (const [label, headerConfig, environmentConfig] of [
  ['MCP', (name: string, value: string) => ({ mcp_servers: { fixture: { url: 'http://127.0.0.1:9', http_headers: { [name]: value } } } }),
    (name: string, value: string) => ({ mcp_servers: { fixture: { command: 'fixture', env: { [name]: value } } } })],
  ['model', (name: string, value: string) => ({ model_providers: { fixture: { name: 'fixture', http_headers: { [name]: value } } } }),
    (name: string, value: string) => ({ model_providers: { fixture: { name: 'fixture', query_params: { [name]: value } } } })],
] as const) for (const name of ['AUTHORIZATION', 'Proxy-Authorization']) {
  test(`${label} ${name} first-word grammar is scoped to an HTTP header`, async () => {
    const messages = ['Daily inventory.', 'Exact ApiKey inventory.'];
    assert.deepEqual(await publishedMessages(environmentConfig(name, 'ApiKey inventory'), {}, messages),
      ['Daily inventory.', `Exact ${mask}.`]);
    assert.deepEqual(await publishedMessages(headerConfig(name, 'ApiKey inventory'), {}, messages),
      [`Daily ${mask}.`, `Exact ${mask}.`]);
    assert.deepEqual(await publishedMessages(environmentConfig(name, 'Digest test-key'), {}, ['Genuine test-key.']), [`Genuine ${mask}.`]);
    assert.deepEqual(await publishedMessages(environmentConfig(name, 'ApiKey test-value-0000-fixture'), {}, ['Long test-value-0000-fixture.']),
      [`Long ${mask}.`]);
  });
}

test('a Google selected JSON subject cannot learn a public sibling spelling', async (t) => {
  const decoded = `${fake}-subject`;
  const escaped = String.raw`test\u002dvalue\u002d0000\u002dsubject`;
  const home = await layers(t, { 'subject.json': `{"subject":"${decoded}","label":"${escaped}","nested":{"subject":"${escaped}"}}` });
  await writeFile(join(home, 'external.json'), JSON.stringify({
    type: 'external_account', audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/fixture/providers/fixture',
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'http://127.0.0.1:9/token',
    credential_source: { file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: 'subject' } },
  }));
  assert.deepEqual(await publishedMessages({}, { ...env(home), GOOGLE_APPLICATION_CREDENTIALS: join(home, 'external.json') },
    [`Subject ${decoded}.`, `Escaping example ${escaped}.`]),
  [`Subject ${mask}.`, `Escaping example ${escaped}.`]);
});


for (const kind of ['proxy', 'environment', 'catalog-password', 'catalog-query']) {
  test(`${kind} URL follows its reader's ASCII whitespace rule`, async (t) => {
    const raw = `test-\tvalue-0000%2Ftail`;
    const href = kind === 'environment' ? `wss://public:${raw}@127.0.0.1:9/models` : kind === 'catalog-query' ? `https://127.0.0.1:9/models?token=${raw}&flag=ordinary` :
      `https://public:${raw}@127.0.0.1:9/models`;
    const path = kind === 'environment' ? '.codex/environments.toml' : '.codex/config.toml';
    const content = kind === 'environment' ? `[[environments]]\nid="fixture"\nurl=${JSON.stringify(href)}` :
      `[model_providers.fixture]\nname="fixture"\nmodel_catalog_url=${JSON.stringify(href)}`;
    const home = await layers(t, kind === 'proxy' ? {} : { [path]: content });
    const catalog = kind.startsWith('catalog');
    const config = catalog ? { model_providers: { fixture: { name: 'fixture', model_catalog_url: '[redacted]' } } } : {};
    const origins = { 'model_providers.fixture.model_catalog_url': { name: { type: 'user', file: join(home, path), profile: null }, version: 'sha256:0' } };
    const values = ['test-value-0000/tail', 'test-value-0000%2Ftail', raw];
    if (kind !== 'proxy') values.push(raw.replace('\t', String.raw`\t`));
    const messages = [...values.map((value) => `Entry ${value}.`), 'Public public.'];
    // The environments file reader uses http::Uri, which refuses the tab WHATWG drops.
    const rejected = kind === 'environment';
    assert.deepEqual(await publishedMessages(config, { ...env(home), ...(kind === 'proxy' ? { HTTPS_PROXY: href } : {}) }, messages, origins),
      [...values.map((value) => `Entry ${rejected ? value : mask}.`), 'Public public.']);
  });
}

const decoded = `${fake}-pair`;
const escaped = String.raw`test\u002dvalue\u002d0000\u002dpair`;
for (const [route, path, content, config] of [
  ['AWS SSO', '.aws/sso/cache/fixture.json', `{"accessToken":"${decoded}","clientId":"${escaped}"}`, {}],
  ['AWS login', '.aws/login/cache/fixture.json', `{"accessToken":{"secretAccessKey":"${decoded}","accountId":"${escaped}"}}`, {}],
  ['MCP OAuth', '.codex/.credentials.json', `{"fixture":{"access_token":"${decoded}","client_id":"${escaped}"}}`, { mcp_oauth_credentials_store: 'file' }],
  ['gateway OAuth', '.codex/secrets/gateway_oauth.json', `{"fixture":{"access_token":"${decoded}","authorization_id":"${escaped}"}}`, {}],
  ['environment TOML', '.codex/environments.toml', `[[environments]]\nid="${escaped}"\nprogram="fixture"\nenv={ API_KEY="${decoded}" }`, {}],
  ['config TOML', '.codex/config.toml', `[model_providers.fixture]\nname="${escaped}"\nexperimental_bearer_token="${decoded}"`,
    { model_providers: { fixture: { name: decoded, experimental_bearer_token: decoded } } }],
] as const) {
  test(`${route} preserves an equal public field's own escape spelling`, async (t) => {
    const home = await layers(t, { [path]: content });
    assert.deepEqual(await publishedMessages(config, env(home), [`Credential ${decoded}.`, `Public example ${escaped}.`]),
      [`Credential ${mask}.`, `Public example ${escaped}.`]);
  });
}

test('a plugin JSON header learns its own spelling and leaves an equal manifest description visible', async (t) => {
  const home = await pluginHome(t, { fixture: {
    '.codex-plugin/plugin.json': `{"name":"fixture","description":"${escaped}"}`,
    '.mcp.json': `{"mcpServers":{"fixture":{"url":"http://127.0.0.1:9","http_headers":{"X-Api-Key":"${decoded}"}}}}`,
  } });
  assert.deepEqual(await publishedMessages(home.config, env(home.home), [`Credential ${decoded}.`, `Public example ${escaped}.`]),
    [`Credential ${mask}.`, `Public example ${escaped}.`]);
});
