// ------------------------------------------------------------------------------------------------
//                storeFieldLists.test.ts - Each ambient store's credentials from its owner's own list, also as the file writes them (item 6, review 21)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

/** The whole value replaced, never a part of it. */
const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const ordinary = (guard: { redact: (text: string) => string }, text: string) => assert.equal(guard.redact(text), text);
const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });

async function guarded(files: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {}, providers?: unknown) {
  const scene = openCodeConfigurationScene({ files, report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', GOOGLE_APPLICATION_CREDENTIALS: '', ...env },
    ...(providers === undefined ? {} : { providers }) });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}

const COMMAND = 'aws sso login --profile corp-dev';
const HELPERS = { awsAuthRefresh: COMMAND, awsCredentialExport: '/usr/local/bin/export-aws-credentials', apiKeyHelper: '/usr/local/bin/claude-key-helper',
  gcpAuthRefresh: 'gcloud auth application-default login', otelHeadersHelper: '/opt/otel/headers-helper.sh', proxyAuthHelper: '/opt/proxy/auth-helper.sh' };

test('review 21 P1-1: Claude Code\'s credential helpers, in every settings file the agent SDK copies or Claude Code reads, are commands and '
  + 'stay ordinary; its settings env is judged by the literal rule', async () => {
  for (const file of ['home/.claude/cowork_settings.json', 'home/.claude/settings.json', 'proj/.claude/settings.json', 'proj/.claude/settings.local.json']) {
    const guard = await guarded({ [file]: JSON.stringify({ ...HELPERS, env: { ANTHROPIC_API_KEY: 'test-value-0000-settings-api-key',
      ANTHROPIC_MODEL: 'claude-opus-4-6-20260101', ANTHROPIC_BASE_URL: 'https://gateway.corp.example/anthropic' } }) });
    ordinary(guard, `Run ${COMMAND} first.`);
    for (const value of Object.values(HELPERS)) ordinary(guard, value);
    assert.equal(hidden(guard, 'test-value-0000-settings-api-key'), true, file);
    ordinary(guard, 'claude-opus-4-6-20260101 https://gateway.corp.example/anthropic');
  }
});

test('review 21 P1-1: what a credential helper prints no file holds, so each one Claude Code\'s settings or an MCP server names is untraced, '
  + 'once OpenCode can use its Claude agent provider', async () => {
  const { openCodeStoreCredentials } = await import('../src/node/ambient/stores.js');
  const scene = openCodeConfigurationScene({ report, env: {}, files: {
    'home/.claude/settings.json': JSON.stringify({ apiKeyHelper: '/usr/local/bin/claude-key-helper', awsAuthRefresh: COMMAND }),
    'home/.claude.json': JSON.stringify({ mcpServers: { corp: { type: 'http', url: 'https://mcp.corp.example/mcp', headersHelper: '/opt/mcp/headers.sh' } } }),
  } });
  try {
    const launch = { kind: 'launch' as const, directory: scene.project, documents: [], report: {}, process: { env: { HOME: scene.home }, cwd: scene.project } };
    assert.equal((await openCodeStoreCredentials(launch, true)).untraced, 3);
    assert.equal((await openCodeStoreCredentials(launch, false)).untraced, 0);
  } finally {
    scene.dispose();
  }
});

test('review 21 P1-1: through the instance, a credential helper leaves protection partial once OpenCode reports its Claude agent provider',
  { skip: process.platform === 'darwin' && 'the macOS keychain the agent SDK falls back to is untraced then too' }, async () => {
  const claudeAgent = { data: [{ id: 'claude-agent', integrationID: 'claude-agent', name: 'Claude Agent', activation: 'enabled',
    package: '@opencode/ai/providers/anthropic', settings: {} }] };
  const helper = { 'home/.claude/settings.json': JSON.stringify({ apiKeyHelper: '/usr/local/bin/claude-key-helper' }) };
  assert.deepEqual((await guarded(helper, {}, claudeAgent)).protection(), { status: 'incomplete', reasons: ['ambient_credentials_untraced'] });
  assert.deepEqual((await guarded(helper, {}, { data: [] })).protection(), { status: 'complete' });
  assert.deepEqual((await guarded({}, {}, claudeAgent)).protection(), { status: 'complete' });
});

test('review 21 P1-1: the learning counts each credential helper untraced once OpenCode reports its Claude agent provider, and none '
  + 'before, whatever else it counts (the macOS keychain included)', async () => {
  const { openCodeAmbientCredentials } = await import('../src/node/ambient/index.js');
  const claudeAgent = { data: [{ id: 'claude-agent', integrationID: 'claude-agent', name: 'Claude Agent', activation: 'enabled',
    package: '@opencode/ai/providers/anthropic', settings: {} }] };
  const untraced = async (files: Readonly<Record<string, string>>, providers: unknown) => {
    const scene = openCodeConfigurationScene({ report, env: {}, files });
    try {
      return (await openCodeAmbientCredentials({ kind: 'launch', directory: scene.project, documents: [], report: { providers },
        process: { env: { HOME: scene.home, AWS_EC2_METADATA_DISABLED: 'true' }, cwd: scene.project } })).untraced;
    } finally {
      scene.dispose();
    }
  };
  const helpers = { 'home/.claude/settings.json': JSON.stringify({ apiKeyHelper: '/usr/local/bin/claude-key-helper', awsAuthRefresh: COMMAND }) };
  assert.equal(await untraced(helpers, claudeAgent) - await untraced({}, claudeAgent), 2);
  assert.equal(await untraced(helpers, { data: [] }) - await untraced({}, { data: [] }), 0);
});

test('review 21 P1-1: OpenCode\'s own earlier sign-in file by its own schema: a well-known provider\'s token is a credential, and the '
  + 'variable its key names is not', async () => {
  const guard = await guarded({ 'home/.local/share/opencode/auth.json': JSON.stringify({
    'https://opencode.corp.example': { type: 'wellknown', key: 'CORP_GATEWAY_TOKEN', token: 'test-value-0000-wellknown-token' } }) });
  assert.equal(hidden(guard, 'test-value-0000-wellknown-token'), true);
  ordinary(guard, 'export CORP_GATEWAY_TOKEN');
});

test('review 23 P1: Claude Code\'s credentials file is learned by the fields its own writers give each section: every entry\'s tokens and '
  + 'client secrets at the floor, never its configuration (an MCP server\'s address, client id and scope); a map key stays ordinary', async () => {
  const guard = await guarded({ 'home/.claude/.credentials.json': JSON.stringify({
    claudeAiOauth: { accessToken: 'test-value-0000-claude-oauth-access', refreshToken: 'test-value-0000-claude-oauth-refresh', expiresAt: 1 },
    mcpOAuth: { 'corp|0a1b': { serverName: 'corp', serverUrl: 'https://mcp.corp.example/mcp', accessToken: 'test-value-0000-mcp-access',
      refreshToken: 'test-value-0000-mcp-refresh', clientId: 'corp-client-0000', clientSecret: 'test-value-0000-mcp-client-secret', scope: 'tools:read tools:write' } },
    mcpOAuthClientConfig: { 'corp|0a1b': { clientSecret: 'test-value-0000-configured-client-secret' } } }) });
  for (const value of ['test-value-0000-claude-oauth-access', 'test-value-0000-claude-oauth-refresh', 'test-value-0000-mcp-access', 'test-value-0000-mcp-refresh',
    'test-value-0000-mcp-client-secret', 'test-value-0000-configured-client-secret']) assert.equal(hidden(guard, value), true, value);
  ordinary(guard, 'corp|0a1b corp https://mcp.corp.example/mcp corp-client-0000 tools:read tools:write');
});

test('review 21 P1-4: an MCP server\'s headers in Claude Code\'s global configuration, global or a project\'s, by the literal header rule '
  + '(the token after the scheme, a credential-term header\'s whole value beside it), and its env by the literal rule', async () => {
  const guard = await guarded({ 'home/.claude.json': JSON.stringify({
    mcpServers: { corp: { type: 'http', url: 'https://mcp.corp.example/mcp', headers: { Authorization: 'Bearer test-value-0000-claude-mcp-bearer-token',
      'Anthropic-Version': '2023-06-01' } } },
    projects: { '/work/app': { mcpServers: { local: { command: 'npx', args: ['-y', '@corp/mcp'], env: { GITHUB_TOKEN: 'test-value-0000-project-github-token',
      LOG_LEVEL: 'verbose-info' } }, remote: { type: 'sse', url: 'https://sse.corp.example', headers: { 'X-Api-Key': 'test-value-0000-project-api-key' } } } } } }) });
  for (const value of ['test-value-0000-claude-mcp-bearer-token', 'test-value-0000-project-github-token', 'test-value-0000-project-api-key']) {
    assert.equal(hidden(guard, value), true, value);
  }
  // Authorization carries a credential term: its whole value is protected beside the token (Cursor's review 35); the scheme alone is text.
  assert.equal(guard.redact('Authorization: Bearer test-value-0000-claude-mcp-bearer-token'), 'Authorization: [REDACTED]');
  ordinary(guard, 'Anthropic-Version: 2023-06-01, LOG_LEVEL=verbose-info, npx -y @corp/mcp, a Bearer scheme');
});

const EXTERNAL = { type: 'external_account', audience: '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/q',
  subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'https://sts.googleapis.com/v1/token', credential_source: { file: 'subject.txt' } };
const basic = (id: string, secret: string) => Buffer.from(`${id}:${secret}`, 'utf8').toString('base64');

test('review 21 P1-2: an external account\'s client secret in either spelling, as BaseExternalAccountClient reads it, and the Basic token '
  + 'the token exchange sends with its client id, at the top level and one level down', async () => {
  for (const client of [{ client_id: 'client-id-0000', clientSecret: 'test-value-0000-camel-client-secret' },
    { clientId: 'client-id-0000', clientSecret: 'test-value-0000-camel-client-secret' }, { client_id: 'client-id-0000', client_secret: 'test-value-0000-camel-client-secret' }]) {
    const credential = { ...EXTERNAL, ...client };
    for (const file of [credential, { type: 'impersonated_service_account', service_account_impersonation_url: 'https://iamcredentials.googleapis.com/v1/serviceAccounts/fixture:generateAccessToken',
      source_credentials: credential }]) {
      const guard = await guarded({ 'proj/adc.json': JSON.stringify(file), 'proj/subject.txt': 'literal-subject-0000' }, { GOOGLE_APPLICATION_CREDENTIALS: 'adc.json' });
      for (const value of ['test-value-0000-camel-client-secret', basic('client-id-0000', 'test-value-0000-camel-client-secret')]) {
        assert.equal(hidden(guard, value), true, `${JSON.stringify(client)} ${file.type} ${value}`);
      }
      ordinary(guard, 'client-id-0000');
    }
  }
});

test('review 21 P1-2: an external authorized user\'s refresh token, client secret and Basic token, as its client reads them (snake case '
  + 'only); a camelCase secret its library never reads stays ordinary', async () => {
  const guard = await guarded({ 'proj/adc.json': JSON.stringify({ type: 'external_account_authorized_user', audience: '//iam.googleapis.com/locations/global/workforcePools/p',
    client_id: 'client-id-0000', client_secret: 'test-value-0000-workforce-secret', refresh_token: 'test-value-0000-workforce-refresh',
    token_url: 'https://sts.googleapis.com/v1/oauthtoken' }) }, { GOOGLE_APPLICATION_CREDENTIALS: 'adc.json' });
  for (const value of ['test-value-0000-workforce-secret', 'test-value-0000-workforce-refresh', basic('client-id-0000', 'test-value-0000-workforce-secret')]) {
    assert.equal(hidden(guard, value), true, value);
  }
  const user = await guarded({ 'proj/adc.json': JSON.stringify({ type: 'authorized_user', client_id: 'client-id-0000', client_secret: 'test-value-0000-user-secret',
    clientSecret: 'literal-never-read-0000', refresh_token: 'test-value-0000-user-refresh' }) }, { GOOGLE_APPLICATION_CREDENTIALS: 'adc.json' });
  assert.equal(hidden(user, 'test-value-0000-user-secret'), true);
  ordinary(user, 'literal-never-read-0000');
});

const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC-test-value-0000-sa-key-body\n-----END PRIVATE KEY-----\n';

test('review 21 P1-3: a service account\'s key printed from its file (JSON-escaped newlines) shows no part of the key; its account stays '
  + 'readable', async () => {
  const file = JSON.stringify({ type: 'service_account', project_id: 'corp-project', private_key_id: 'abc123', private_key: PRIVATE_KEY,
    client_email: 'sa@corp-project.iam.gserviceaccount.com' }, null, 2);
  const guard = await guarded({ 'proj/sa.json': file }, { GOOGLE_APPLICATION_CREDENTIALS: 'sa.json' });
  const printed = guard.redact(`$ cat sa.json\n${file}\n`);
  assert.equal(printed.includes('test-value-0000-sa-key-body'), false, printed);
  assert.equal(printed.includes('sa@corp-project.iam.gserviceaccount.com'), true, printed);
});

test('review 21 P1-3: every JSON store\'s values are protected as the file writes them too: an AWS login cache\'s DPoP key, Claude Code\'s '
  + 'credentials and a background handoff file written with escapes', async () => {
  const dpop = '-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIBtest-value-0000-dpop-key-body\n-----END EC PRIVATE KEY-----\n';
  const login = JSON.stringify({ accessToken: { accessKeyId: 'ASIATESTVALUE0000KEY', secretAccessKey: 'test-value-0000-login-secret' }, dpopKey: dpop });
  const credentials = '{"claudeAiOauth":{"accessToken":"test-value-0000\\/claude\\/access","refreshToken":"test-value-0000\\u002dclaude-refresh"}}';
  const handoff = '{"gatewayToken":"test-value-0000\\/gateway\\/token"}';
  const guard = await guarded({ 'home/.aws/login/cache/session.json': login, 'home/.claude/.credentials.json': credentials, 'proj/bg/auth.json': handoff },
    { CLAUDE_BG_AUTH_SNAPSHOT_PATH: 'bg/auth.json' });
  for (const [name, text] of [['login', login], ['credentials', credentials], ['handoff', handoff]]) {
    const printed = guard.redact(text);
    assert.equal(/test-value-0000/u.test(printed), false, `${name}: ${printed}`);
  }
});
