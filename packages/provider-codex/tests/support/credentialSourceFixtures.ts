// Place decoded and written fixture text at the source declared by the independent credential matrix.
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { EXPECTED_CREDENTIAL_SOURCES as EXPECTED, type Encoding, type ExpectedSource } from './credentialSourceExpectations.js';
import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA, pluginHome } from './pluginHome.js';
import { layers } from './redactedLayerReplay.js';

import { env, environment, valueAt, host, proxy, provider, mcp, external, subjectPath, sourceFiles, toml, urlQuote, catalog, stored, tokenFile, dotenvFile, assignedHeader, plugin, google, type Build } from './credentialFixtureBuilders.js';

export interface MatrixRoute {
  readonly key: ExpectedSource;
  readonly label: string;
  readonly build: Build;
  /** The reader's boundary before any downstream spelling is considered. */
  readonly boundary?: 'intact' | 'horizontal' | 'python-strip';
  /** A grammar which embeds the fixture text rather than reading it as a value. */
  readonly wrapper?: (text: string) => string;
  /** This route has only a prefix of the source's possible encoding layers. */
  readonly written?: readonly Encoding[];
  readonly rawColon?: true;
  readonly echo?: (written: string) => string;
  /** The name of an environment entry cannot itself be an HTTP authorization name. */
  readonly envNames?: true;
}

const rows: MatrixRoute[] = [];
function route(key: ExpectedSource, label: string, build: Build, options: Omit<MatrixRoute, 'key' | 'label' | 'build'> = {}) {
  rows.push({ key, label, build, ...options });
}

export const CREDENTIAL_MATRIX_ROUTES: readonly MatrixRoute[] = rows;
route('application', 'explicit extra secret', (_t, input) => ({ ...environment({}), extra: [input.text] }));
for (const key of ['nativeVariable', 'libraryVariable'] as const) {
  for (const name of EXPECTED[key].sites) {
    route(key, name, (_t, input) => environment({ [name]: input.text }), { written: [] });
    if (!name.startsWith('CODEX_')) route(key, `dotenv ${name}`, (t, input) => dotenvFile(name, input.render(input.text))(t));
  }
}
const designated = 'FIXTURE_DESIGNATED';
for (const path of [
  ['model_providers', 'fixture', 'env_key'], ['mcp_servers', 'fixture', 'bearer_token_env_var'],
  ['features', 'multi_agent_v2', 'message_board_remote', 'bearer_token_env_var'],
  ['profiles', 'fixture', 'features', 'multi_agent_v2', 'message_board_remote', 'bearer_token_env_var'],
  ['permissions', 'fixture', 'network', 'mitm', 'actions', 'fixture', 'aws_sigv4', 'secret_access_key', 'env_var'],
  ['permissions', 'fixture', 'network', 'mitm', 'actions', 'fixture', 'aws_sigv4', 'session_token', 'env_var'],
] as const) {
  route('designatedVariable', path.join('.'), (t, input) => dotenvFile(designated, input.render(input.text), valueAt(path, designated))(t));
}
for (const placement of [
  { features: { network_proxy: { credentials: { fixture: { env: [designated] } } } } },
  { profiles: { fixture: { features: { network_proxy: { credentials: { fixture: { env: [designated] } } } } } } },
  { permissions: { fixture: { network: { mitm: { actions: { fixture: { inject_request_headers: [{ secret_env_var: designated }] } } } } } } },
  { permissions: { fixture: { network: { mitm: { actions: { fixture: { body_secret_substitution: { replacements: [{ secret: { env_var: designated } }] } } } } } } } },
]) {
  route('designatedVariable', JSON.stringify(placement).replaceAll('"', ''), (t, input) => dotenvFile(designated, input.render(input.text), placement)(t));
}
route('designatedVariable', 'plugin bearer_token_env_var', plugin({
  server: () => JSON.stringify({ url: host, bearer_token_env_var: designated }),
  dotenv: (input) => `${designated}="${input.render(input.text)}"\n`,
}));
route('dotenvAssignment', 'literal assignment becomes OPENAI_API_KEY', (t, input) => dotenvFile('OPENAI_API_KEY', input.render(input.text))(t));
route('dotenvConstituent', 'dotenv assignment substituted into a mixed credential', (t, input) => sourceFiles(t, {
  '.codex/.env': `FIXTURE_PART="${input.render(input.text)}"\nFIXTURE_DESIGNATED="prefix-\${FIXTURE_PART}-suffix"\n`,
}, provider({ env_key: designated })));
route('dotenvPercentConstituent', 'dotenv assignment substituted into encoded proxy password', (t, input) => sourceFiles(t, {
  '.codex/.env': `FIXTURE_PART="${input.render(input.text)}"\nHTTPS_PROXY="${proxy('prefix-${FIXTURE_PART}-suffix')}"\n`,
}));
for (const name of EXPECTED.proxyPassword.sites) {
  route('proxyPassword', name, (_t, input) => environment({ [name]: proxy(input.wire(input.text)) }), { written: ['percent'], rawColon: true });
}
for (const name of EXPECTED.otlpList.sites) {
  route('otlpList', name, (t, input) => sourceFiles(t, {
    '.codex/.env': assignedHeader(name, input, `${input.name}=`, input.scheme === 'Signature' ? input.scheme : undefined),
  }));
}
for (const key of ['mcpEnvironmentHeader', 'modelEnvironmentHeader'] as const) {
  route(key, key, (t, input) => sourceFiles(t, { '.codex/.env': assignedHeader('FIXTURE_HEADER', input) },
    (key === 'mcpEnvironmentHeader' ? mcp : provider)({ env_http_headers: { [input.name]: 'FIXTURE_HEADER' } })));

}
route('mcpEnvironmentHeader', 'plugin env_http_headers', plugin({
  server: (input) => JSON.stringify({ url: host, env_http_headers: { [input.name]: 'FIXTURE_HEADER' } }),
  dotenv: (input) => assignedHeader('FIXTURE_HEADER', input),
}));
route('forwardedVariable', 'config local env_vars', (t, input) => dotenvFile(input.name, input.render(input.text),
  { mcp_servers: { fixture: { command: 'fixture', env_vars: [input.name] } } })(t), { envNames: true });
for (const [label, agent] of [['Codex plugin local env_vars', false], ['Agent plugin overlay local env_vars', true]] as const) {
  route('forwardedVariable', label, async (t, input) => {
    const server = { command: 'fixture', env_vars: [input.name] };
    const files = { '.codex-plugin/plugin.json': { name: 'fixture' }, '.mcp.json': { mcpServers: { fixture: server } },
      ...(agent ? { 'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'fixture', version: '1.0.0' },
        'mcp.json': { $schema: AGENT_MCP_SCHEMA, mcpServers: { fixture: { type: 'stdio', command: 'fixture' } } } } : {}) };
    const home = await pluginHome(t, { fixture: files });
    await writeFile(join(home.codexHome, '.env'), `${input.name}="${input.render(input.text)}"\n`);
    return { config: home.config, env: env(home.home) };
  }, { envNames: true });
}
for (const [key, path] of [
  ['modelBearer', ['model_providers', 'fixture', 'experimental_bearer_token']],
  ['messageBoardBearer', ['features', 'multi_agent_v2', 'message_board_remote', 'bearer_token']],
  ['messageBoardBearer', ['profiles', 'fixture', 'features', 'multi_agent_v2', 'message_board_remote', 'bearer_token']],
  ['mcpClientSecret', ['mcp_servers', 'fixture', 'oauth', 'client_secret']],
  ['enterpriseClientSecret', ['mcp_enterprise_managed_auth', 'idp', 'client_secret']],
] as const) route(key, path.join('.'), toml(path));

for (const [key, path] of [
  ['mcpLiteral', ['mcp_servers', 'fixture', 'http_headers']],
  ['processEnvironment', ['mcp_servers', 'fixture', 'env']],
  ['processEnvironment', ['shell_environment_policy', 'set']],
  ['redactedMap', ['model_providers', 'fixture', 'http_headers']],
  ['modelQueryParameter', ['model_providers', 'fixture', 'query_params']],
  ...['exporter', 'trace_exporter', 'metrics_exporter'].flatMap((kind) =>
    ['otlp-http', 'otlp-grpc'].map((variant) => ['redactedMap', ['otel', kind, variant, 'headers']] as const)),
] as const) {
  route(key, path.join('.'), (t, input) => toml([...path, input.name], undefined, undefined, false, path[0] === 'otel')(t, input));
}
for (const path of [['auth'], ['aws', 'credential_export'], ['aws', 'auth_refresh'], ['gateway_oauth', 'credential_export']]) {
  route('redactedArgument', path.join('.'), toml(['model_providers', 'fixture', ...path, 'args'], undefined, undefined, true));
}
route('catalogUrl', 'whole catalog URL', toml(catalog), { wrapper: (value) => `${host}/${encodeURIComponent(value)}` });
route('oauthUrl', 'whole gateway OAuth URL', toml(['model_providers', 'fixture', 'gateway_oauth', 'token_url']),
  { wrapper: (value) => `${host}/${encodeURIComponent(value)}` });
route('catalogPassword', 'catalog URL password', toml(catalog, urlQuote, proxy));
const query = (value: string) => `${host}/models?token=${value}`;
route('catalogQuery', 'catalog URL query', toml(catalog, (raw) => `"${query(raw)}"`, query));
route('pluginClientSecret', 'plugin OAuth secret', plugin({ server: (input) => `{"url":"${host}","oauth":{"client_id":"fixture","client_secret":"${input.render(input.text)}"}}` }));
for (const [name, agent] of [['http_headers', false], ['env', false], ['headers', true], ['env', true]] as const) {
  route(name === 'env' ? 'pluginEnvironment' : 'pluginLiteral', `${agent ? 'Agent' : 'Codex'} plugin ${name}`, plugin({ agent,
    server: (input) => `{${name === 'env' ? '"type":"stdio","command":"fixture"' : `"type":"streamable-http","url":"${host}"`},
      "${name}":{${JSON.stringify(input.name)}:"${input.render(input.text)}"}}`,
  }));
}
route('environmentsBearer', 'environments bearer token', stored('.codex/environments.toml', (value) => `[[environments]]\nid="fixture"\nurl="wss://127.0.0.1:9"\nauth_bearer_token="${value}"`));
route('environmentsMap', 'environments.env table', (t, input) => sourceFiles(t, {
  '.codex/environments.toml': `[[environments]]\nid="fixture"\nprogram="fixture"\n[environments.env]\n${input.name}="${input.render(input.text)}"\n`,
}), { envNames: true });
route('environmentsUrl', 'environments.URL remains public without credentials', stored('.codex/environments.toml',
  (value) => `[[environments]]\nid="fixture"\nurl="${value}"`), { wrapper: (value) => `wss://127.0.0.1:9/${encodeURIComponent(value)}` });
route('environmentsPassword', 'environments URL password', stored('.codex/environments.toml',
  (value) => `[[environments]]\nid="fixture"\nurl=${urlQuote(value).replace('http:', 'wss:')}\n`));
for (const [label, build] of [
  ['proxy user', (_t, input) => environment({ HTTPS_PROXY: `wss://${encodeURIComponent(input.text)}@127.0.0.1:9` })],
  ['proxy query', (_t, input) => environment({ HTTPS_PROXY: query(encodeURIComponent(input.text)) })],
  ['environments user', stored('.codex/environments.toml', (value) => `[[environments]]\nid="fixture"\nurl="wss://${encodeURIComponent(value)}@127.0.0.1:9"`)],
  ['environments query', stored('.codex/environments.toml', (value) => `[[environments]]\nid="fixture"\nurl="${query(encodeURIComponent(value)).replace('http:', 'wss:')}"`)],
  ['catalog user', toml(catalog, (value) => `"wss://${encodeURIComponent(value)}@127.0.0.1:9"`, (value) => `wss://${encodeURIComponent(value)}@127.0.0.1:9`)],
] as const satisfies readonly (readonly [string, Build])[]) route('publicUrlPart', label, build);
for (const [label, field] of [
  ['OpenAI API key', (v: string) => `"OPENAI_API_KEY":"${v}"`],
  ...['id_token', 'access_token', 'refresh_token'].map((key) => [key, (v: string) => `"tokens":{"${key}":"${v}"}`] as const),
  ['record key', (v: string) => `"agent_identity":{"agent_private_key":"${v}"}`],
  ['personal access token', (v: string) => `"personal_access_token":"${v}"`],
  ['bedrock key', (v: string) => `"bedrock_api_key":{"api_key":"${v}"}`],
  ...['secret_access_key', 'session_token'].map((key) => [key, (v: string) => `"bedrock_access_keys":{"${key}":"${v}"}`] as const),
] as const) route('authStore', label, stored('.codex/auth.json', (raw) => `{${field(raw)}}`));
route('identityClaims', 'JWT agent identity claim', stored('.codex/auth.json', (value) =>
  JSON.stringify({ agent_identity: `fake.${Buffer.from(`{"agent_private_key":"${value}"}`).toString('base64url')}.fake` })));
for (const field of ['access_token', 'refresh_token']) {
  route('oauthStore', field, stored('.codex/.credentials.json', (v) => `{"fixture":{"${field}":"${v}"}}`, { mcp_oauth_credentials_store: 'file' }));
  route('gatewayStore', field, stored('.codex/secrets/gateway_oauth.json', (v) => `{"fixture":{"${field}":"${v}"}}`));
}
route('azureFederatedToken', 'Azure token file', tokenFile('AZURE_FEDERATED_TOKEN_FILE'));
route('openaiIdentityToken', 'OpenAI identity file', tokenFile('OPENAI_IDENTITY_TOKEN_FILE'));
route('awsTokenFile', 'AWS web identity token file', tokenFile('AWS_WEB_IDENTITY_TOKEN_FILE'), { boundary: 'intact' });
route('awsTokenFile', 'AWS container token file', tokenFile('AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'), { boundary: 'intact' });
route('awsTokenFile', 'AWS profile web identity token file', async (t, input) => {
  const home = await layers(t, { 'token.txt': input.text });
  await writeFile(join(home, 'aws-config'), `[default]\nweb_identity_token_file = ${join(home, 'token.txt')}\n`);
  return environment({ ...env(home), AWS_CONFIG_FILE: join(home, 'aws-config') });
}, { boundary: 'intact' });
for (const file of ['credentials', 'config']) for (const field of ['aws_secret_access_key', 'aws_session_token']) {
  route('awsProfile', `${file} ${field}`, stored(`.aws/${file}`, (v) => `[default]\n${field} = ${v}\n`), { boundary: 'horizontal' });
}
for (const field of ['accessToken', 'refreshToken', 'clientSecret']) {
  route('awsSsoCache', field, stored('.aws/sso/cache/fixture.json', (v) => `{"${field}":"${v}"}`));
}
for (const field of ['accessToken', 'refreshToken', 'idToken', 'dpopKey', 'secretAccessKey', 'sessionToken']) {
  route('awsLoginCache', field, stored('.aws/login/cache/fixture.json', (v) => ['secretAccessKey', 'sessionToken'].includes(field)
    ? `{"accessToken":{"${field}":"${v}"}}` : `{"${field}":"${v}"}`));
}
for (const [type, field] of [
  ['service_account', 'private_key'], ['authorized_user', 'client_secret'], ['authorized_user', 'refresh_token'],
  ['external_account_authorized_user', 'client_secret'], ['external_account_authorized_user', 'refresh_token'],
  ['external_account_authorized_user', 'token'], ['external_account', 'client_secret'], ['impersonated_service_account', 'source_credentials.refresh_token'],
]) {
  // Each record is one google-auth's constructor accepts, the field under test aside.
  const user = (refreshToken: string) => `{"type":"authorized_user","client_id":"fixture","client_secret":"fixture","refresh_token":"${refreshToken}"}`;
  const others = type === 'authorized_user' ? ['client_id', 'client_secret', 'refresh_token'].filter((name) => name !== field).map((name) => `"${name}":"fixture",`).join('')
    : type === 'external_account' ? `"credential_source":{"url":"${host}/subject"},` : '';
  route('googleAccount', `${type} ${field}`, (t, input) => google(t, {}, () => type === 'impersonated_service_account'
    ? `{"type":"${type}","service_account_impersonation_url":"${host}/v1/projects/-/serviceAccounts/fixture:generateAccessToken","source_credentials":${user(input.render(input.text))}}`
    : `{"type":"${type}",${others}"${field}":"${input.render(input.text)}"}`));
}
route('googleSubjectText', 'external-account text subject', (t, input) => google(t, { [subjectPath]: input.text },
  (home) => external({ file: join(home, subjectPath) })), { boundary: 'intact' });
const subjectJson = (written: string) => `{"issuer":"fixture-public-issuer","subject":"${written}"}`;
route('googleSubjectJson', 'external-account JSON subject', (t, input) => google(t, {
  'subject.json': subjectJson(input.render(input.text)),
}, (home) => external({ file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: 'subject' } })), { echo: subjectJson, boundary: 'intact' });
for (const field of ['id_token', 'saml_response']) {
  const tokenType = 'urn:ietf:params:oauth:token-type:' + (field === 'id_token' ? 'id_token' : 'saml2');
  route('googleExecutable', field, (t, input) => google(t, {
    'output.json': `{"version":1,"success":true,"expiration_time":4102444800,"token_type":"${tokenType}","${field}":"${input.render(input.text)}"}`,
  }, (home) => external({ executable: { command: 'fixture', output_file: join(home, 'output.json') } }),
  { GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' }));
}
route('googleHeader', 'external-account headers', (t, input) => google(t, {}, () =>
  `{"type":"external_account","credential_source":{"url":"${host}/subject","headers":{${JSON.stringify(input.name)}:"${input.render(input.text)}"}}}`));
route('gcloudProxy', 'gcloud named profile proxy', stored('.config/gcloud/configurations/config_default', (v) => `[proxy]\npassword = ${v}\n`), { boundary: 'python-strip' });
route('gcloudAccessToken', 'gcloud access token via environment', tokenFile('CLOUDSDK_AUTH_ACCESS_TOKEN_FILE'));
route('gcloudAccessToken', 'gcloud named profile token file', async (t, input) => {
  const home = await layers(t, { 'token.txt': input.text, '.config/gcloud/configurations/config_default': '[auth]\n' });
  await writeFile(join(home, '.config/gcloud/configurations/config_default'), `[auth]\naccess_token_file = ${join(home, 'token.txt')}\n`);
  return environment(env(home));
});
const pem = (value: string) => `-----BEGIN PRIVATE KEY-----\n${value}\n-----END PRIVATE KEY-----`;
route('googlePrivateKey', 'Google certificate configuration key', async (t, input) => {
  const home = await layers(t, { 'client.key': input.text, 'client.pem': '-----BEGIN CERTIFICATE-----test-value-0000-public-----END CERTIFICATE-----' });
  await writeFile(join(home, 'certificate_config.json'), JSON.stringify({ cert_configs: { workload: { cert_path: join(home, 'client.pem'), key_path: join(home, 'client.key') } } }));
  return environment({ ...env(home), GOOGLE_API_CERTIFICATE_CONFIG: join(home, 'certificate_config.json') });
}, { wrapper: pem });
for (const exporter of ['exporter', 'trace_exporter', 'metrics_exporter']) {
  route('otlpPrivateKey', exporter, async (t, input) => {
    const home = await layers(t, { 'client.key': input.text, 'client.pem': '-----BEGIN CERTIFICATE-----test-value-0000-public-----END CERTIFICATE-----' });
    return { env: env(home), config: { otel: { [exporter]: { 'otlp-http': { endpoint: host, tls: { 'client-private-key': join(home, 'client.key') } } } } } };
  }, { wrapper: pem });
}
