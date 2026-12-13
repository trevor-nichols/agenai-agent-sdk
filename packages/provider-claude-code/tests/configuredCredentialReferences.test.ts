// ------------------------------------------------------------------------------------------------
//                configuredCredentialReferences.test.ts - References and layers in the configuration Claude Code reports
// ------------------------------------------------------------------------------------------------
// Reference syntax Claude Code uses as written, the global config's env beneath the settings env, every settings layer
// before Claude's report, a URL's query and password, and the two native expansion passes of MCP headers
// (tests/configuredCredentials.test.ts holds the scopes, the report's divergence and the plugin options).

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { files, PLACEHOLDER, publishedTurn, reporting } from './support/configuredTurns.js';
import { openTestInstance, temporaryDirectory } from './support/harness.js';

const around = (published: string) => published.slice(published.indexOf('upstream said'), published.indexOf('upstream said') + 500);

test('reference syntax Claude Code uses as written is no secret, and a non-empty default inside it is judged as the literal it is', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  // A literal that holds other text beside a reference stays a literal, as does a `$` before anything but an upper-case name.
  // A default under no credential name is a literal there too: only a scheme token of 16 characters or more is a secret.
  const secrets = { settings: 'fake-settings-default-01', header: 'fake-mcp-default-key-01', mixed: 'fake-pass-${UNSET_SUFFIX}',
    dollar: '$ecretFakePassw0rd01', inherited: '${INNER_API_TOKEN:-fake-inner-default-01}', scheme: 'fake-default-scheme-tok-01', settingsScheme: 'fake-settings-scheme-tok-1',
    word: 'fake-assigned-word-01' };
  // Claude applies settings `env` unexpanded (into `.mcp.json` too) and leaves an unset reference without a default as written.
  const settingsEnv = { GITHUB_TOKEN: '${GITHUB_TOKEN:-}', DEPLOY_TOKEN: '${DEPLOY_TOKEN:-}', API_TOKEN: `\${API_TOKEN:-${secrets.settings}}`,
    SHORT_TOKEN: '${SHORT_TOKEN:-short}', DEPLOY_PASSWORD: secrets.mixed, NPM_TOKEN: '$NPM_TOKEN', SERVICE_PASSWORD: secrets.dollar,
    X_UPSTREAM: `\${X_UPSTREAM:-Bearer ${secrets.settingsScheme}}`, BRIDGE_TOKEN: '${env.BRIDGE_TOKEN}', PLAIN_ACCESS_TOKEN: '${GITHUB_TOKEN}',
    SHELL_TOKEN: '${SHELL_TOKEN-}', ASSIGN_TOKEN: '${ASSIGN_TOKEN:=}', CHECK_TOKEN: '${CHECK_TOKEN:?}', NEGOTIATE_AUTH: 'Negotiate ${NEGOTIATE_TICKET}',
    WORD_TOKEN: `\${WORD_TOKEN:=${secrets.word}}` };
  const remote = { type: 'http', url: 'https://mcp.example.invalid/mcp',
    headers: { Authorization: 'Bearer ${UNSET_GH_TOKEN}', 'X-Api-Key': `\${UNSET_API_KEY:-${secrets.header}}`, 'X-Short-Key': '${UNSET_SHORT_KEY:-none}',
      'X-Upstream': `\${UNSET_UPSTREAM:-Bearer ${secrets.scheme}}`, 'X-Note': '${UNSET_NOTE:-Bearer note-tok-1234}' } };
  // The inherited value reaches the stdio server verbatim. No second pass expands its default.
  const tool = { command: '/bin/true', args: ['--token=${GITHUB_TOKEN}'],
    env: { GH_TOKEN: '${GITHUB_TOKEN}', PLAIN_TOKEN: '${UNSET_PLAIN_TOKEN}', X_OPT: '--opt=${INHERITED_SETTING}' } };
  const servers = [
    { name: 'remote', status: 'failed', scope: 'project', source: 'project',
      config: { type: 'http', url: remote.url, headers: { Authorization: 'Bearer ${UNSET_GH_TOKEN}', 'X-Api-Key': secrets.header, 'X-Short-Key': 'none',
        'X-Upstream': `Bearer ${secrets.scheme}`, 'X-Note': 'Bearer note-tok-1234' } } },
    { name: 'tool', status: 'failed', scope: 'project', source: 'project', config: { type: 'stdio', command: '/bin/true', args: ['--token=${GITHUB_TOKEN:-}'] } },
  ];
  const ordinary = 'Export ${GITHUB_TOKEN} before you run gh. echo ${GITHUB_TOKEN:-} ${DEPLOY_TOKEN:-} Bearer ${UNSET_GH_TOKEN} ${UNSET_PLAIN_TOKEN}'
    + ' ${SHORT_TOKEN:-short} short none Export $NPM_TOKEN first. note-tok-1234 ${env.BRIDGE_TOKEN} ${SHELL_TOKEN-} ${ASSIGN_TOKEN:=}'
    + ' ${CHECK_TOKEN:?} Negotiate ${NEGOTIATE_TICKET} fake-inner-default-01';
  const { instance, directory } = await openTestInstance(t, [reporting(`${ordinary} ${Object.values(secrets).join(' ')}`, settingsEnv, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), INHERITED_SETTING: secrets.inherited } });
  await files({ [join(directory, '.mcp.json')]: { mcpServers: { remote, tool } } });
  const published = await publishedTurn(instance, directory);
  assert.ok(published.includes(`upstream said ${ordinary} ${Object.values(secrets).map(() => PLACEHOLDER).join(' ')} here`), around(published));
});

test('the global config\'s env is applied beneath the settings env: its credentials are learned, and a reference expands with it', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const secrets = { global: 'fake-global-config-token-01', shared: 'fake-global-shared-token-1', settings: 'fake-settings-shared-tok-1',
    expanded: 'fake-global-only-value-001' };
  // `UPSTREAM_VALUE` is defined only in the global config, and reaches a stdio server's `env` (which Claude never reports) by a reference.
  const global = { env: { GLOBAL_API_TOKEN: secrets.global, SHARED_TOKEN: secrets.shared, UPSTREAM_VALUE: secrets.expanded, REGION_NAME: 'eu-west-1-zone-b' } };
  const tool = { command: '/bin/true', env: { UPSTREAM_API_KEY: '${UPSTREAM_VALUE}' } };
  const servers = [{ name: 'tool', status: 'failed', scope: 'project', source: 'project', config: { type: 'stdio', command: '/bin/true' } }];
  const ordinary = 'eu-west-1-zone-b';
  const { instance, directory } = await openTestInstance(t, [reporting(`${ordinary} ${Object.values(secrets).join(' ')}`, { SHARED_TOKEN: secrets.settings }, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
  await files({ [join(home, '.claude', '.claude.json')]: global, [join(directory, '.mcp.json')]: { mcpServers: { tool } } });
  const published = await publishedTurn(instance, directory);
  assert.ok(published.includes(`upstream said ${ordinary} ${Object.values(secrets).map(() => PLACEHOLDER).join(' ')} here`), around(published));
});

test('before Claude\'s report every settings layer\'s values are learned, policy included, and a reference expands with each layer\'s', async (t) => {
  const home = await temporaryDirectory(t);
  const [config, cwd, managed] = ['config', 'work', 'managed'].map((name) => join(home, name));
  const values = { managed: 'fake-managed-policy-token-01', user: 'fake-user-settings-token-01', policy: 'fake-policy-shared-value-01',
    local: 'fake-local-shared-value-001' };
  // `SHARED_VALUE` is no credential name: its values are learned only where the header expands it.
  await files({
    [join(managed, 'managed-settings.json')]: { env: { API_TOKEN: values.managed, SHARED_VALUE: values.policy } },
    [join(config, 'settings.json')]: { env: { API_TOKEN: values.user } },
    [join(cwd, '.claude', 'settings.local.json')]: { env: { SHARED_VALUE: values.local } },
    [join(cwd, '.mcp.json')]: { mcpServers: { s: { type: 'http', url: 'http://127.0.0.1:9/mcp', headers: { Authorization: 'Bearer ${SHARED_VALUE}' } } } },
  });
  const env = { HOME: home, CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_MANAGED_SETTINGS_PATH: managed, PATH: '/usr/bin:/bin' };
  const learned = (await claudeCodeReportedCredentials({}, { env, cwd, configDir: config, beforeStart: true })).map(claudeCodeLearnedText);
  assert.deepEqual(Object.entries(values).filter(([, value]) => !learned.includes(value)).map(([layer]) => layer), []);
});

test('a URL\'s query parameters are judged by their names, and its password and each secret in it in every form Claude Code makes', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const env = { PLAIN_VALUE: 'fake-filled-query-0001', REGION: 'eu-west-1-zone-b', HOST_SECRET: 'Fake-Host-Secret-01', IDN_SECRET: 'bücher-fake-secret-01',
    MCP_SECRET_URL: 'https://whole.example.invalid/fake-whole-path-01?key=fake-whole-query-01', OPAQUE_QUERY: 'fake-opaque-query-01',
    HTTP_PROXY: 'http://proxy.example.invalid:3128' };
  const urls = {
    literal: 'https://mcp.example.invalid/sse?api_key=fake-query-key-0000&region=eu&mode=short-key&access_token=abc123&refresh_token=fake<angle>%2Ftoken-01'
      + '&client_secret=fake+plus%2Btoken-01',
    filled: 'https://mcp.example.invalid/sse?api_key=${PLAIN_VALUE}&region=${REGION}&session_token=${UNSET_QUERY_TOKEN}&q=${OPAQUE_QUERY}'
      + '&mode=${UNSET_MODE:-production-mode}&upstream=${HTTP_PROXY}',
    password: 'https://agent:p%40ssw0rd-fake-0000@mcp.example.invalid/mcp',
    caret: 'https://agent:p%40ss^w0rd-fake-01@caret.example.invalid/mcp',
    host: 'https://${HOST_SECRET}.example.invalid/mcp',
    idn: 'https://${IDN_SECRET}.example.invalid/mcp',
    whole: '${MCP_SECRET_URL}',
  };
  const resolved = { ...urls, filled: `https://mcp.example.invalid/sse?api_key=${env.PLAIN_VALUE}&region=${env.REGION}&session_token=\${UNSET_QUERY_TOKEN}`
    + `&q=${env.OPAQUE_QUERY}&mode=production-mode&upstream=`,
    host: `https://${env.HOST_SECRET}.example.invalid/mcp`, idn: `https://${env.IDN_SECRET}.example.invalid/mcp`, whole: env.MCP_SECRET_URL };
  const servers = Object.entries(resolved).map(([name, url]) => ({ name, status: 'failed', scope: 'project', source: 'project', config: { type: 'http', url } }));
  // As written, as the parser serializes them and decoded (both readings of `+`); a value no name explains filled into the query,
  // as in any map; the Basic token Claude sends for the userinfo; the parser's lowercase host and whole punycode label; the URL
  // Claude prints without its query.
  const secrets = ['fake-query-key-0000', 'fake<angle>%2Ftoken-01', 'fake%3Cangle%3E%2Ftoken-01', 'fake<angle>/token-01', 'fake+plus%2Btoken-01',
    'fake plus+token-01', 'fake+plus+token-01', env.PLAIN_VALUE, env.OPAQUE_QUERY, 'p%40ssw0rd-fake-0000', 'p@ssw0rd-fake-0000',
    'YWdlbnQ6cEBzc3cwcmQtZmFrZS0wMDAw', 'p%40ss^w0rd-fake-01', 'p%40ss%5Ew0rd-fake-01', 'p@ss^w0rd-fake-01', 'YWdlbnQ6cEBzc153MHJkLWZha2UtMDE=',
    'fake-host-secret-01', 'xn--bcher-fake-secret-01-pec', 'https://whole.example.invalid/fake-whole-path-01'];
  // A default under no credential name is literal text; Claude blanks a proxy toward a remote URL.
  const ordinary = ['eu', 'short-key', 'abc123', env.REGION, '${UNSET_QUERY_TOKEN}', 'production-mode', env.HTTP_PROXY];
  const { instance, directory } = await openTestInstance(t, [reporting([...secrets, ...ordinary].join(' '), {}, servers)],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...env } });
  await files({ [join(directory, '.mcp.json')]: { mcpServers: Object.fromEntries(Object.entries(urls).map(([name, url]) => [name, { type: 'http', url }])) } });
  const published = await publishedTurn(instance, directory);
  assert.ok(published.includes(`upstream said ${[...secrets.map(() => PLACEHOLDER), ...ordinary].join(' ')} here`), around(published));
});

test('MCP headers distinguish launch credentials from settings references across the two native expansion passes', async (t) => {
  for (const origin of ['launch', 'settings']) {
    const home = await temporaryDirectory(t);
    const spellings = ['$UPPER_NAME', '${UNSET_NAME}', 'Bearer ${UNSET_NAME}', '${SECOND_API_TOKEN}', '${CHAIN_API_TOKEN}'];
    const values = Object.fromEntries(spellings.map((value, i) => ['MY_API_TOKEN_' + i, value]));
    const settings = { ...(origin === 'settings' ? values : {}), HEADER_TAIL: '${SINGLE_CHAR}' };
    const env = { ...values, SINGLE_CHAR: 'x', SECOND_API_TOKEN: 'test-value-0000-second', CHAIN_API_TOKEN: '${THIRD_NAME}', THIRD_NAME: 'test-value-unused-third', ...Object.fromEntries(
      origin === 'settings' ? Object.keys(values).map((key) => [key, 'test-value-0000-shadowed']) : []) };
    const headers = { ...Object.fromEntries(Object.keys(values).map((key, i) => ['X-Key-' + i, '${' + key + '}'])),
      Authorization: '${MY_API_TOKEN_0} ${HEADER_TAIL}' };
    const server = { type: 'http', url: 'http://127.0.0.1:9/mcp', headers };
    const report = { ...server, headers: { ...Object.fromEntries(Object.values(values).map((value, i) => ['X-Key-' + i, value])), Authorization: '$UPPER_NAME ${SINGLE_CHAR}' } };
    const echoed = [...spellings, '$UPPER_NAME x', env.SECOND_API_TOKEN, env.CHAIN_API_TOKEN, env.THIRD_NAME, 'test-value-0000-shadowed'].join(' | ');
    const { instance, directory } = await openTestInstance(t, [reporting(echoed, settings,
      [{ name: 'test', status: 'failed', scope: 'project', config: report }])],
      { env: { ...env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), PATH: '/usr/bin:/bin' } });
    await files({ [join(home, '.claude/settings.json')]: { env: settings }, [join(directory, '.mcp.json')]: { mcpServers: { test: server } } });
    const expected = [...(origin === 'launch' ? spellings.map(() => PLACEHOLDER) : spellings), origin === 'launch' ? PLACEHOLDER : '$UPPER_NAME x', PLACEHOLDER, PLACEHOLDER, env.THIRD_NAME, 'test-value-0000-shadowed'].join(' | ');
    const published = await publishedTurn(instance, directory);
    assert.ok(published.includes('upstream said ' + expected + ' here'), origin + ': ' + around(published));
  }
});

test('a shorter reported plugin option keeps a neighbouring launch value raw and an ordinary header unchanged', async (t) => {
  const home = await temporaryDirectory(t);
  const root = join(home, '.claude/plugins/cache/example/demo/1.0.0');
  const url = 'http://127.0.0.1:9/mcp';
  const headers = { Authorization: '${user_config.scheme} ${HEADER_PART}', 'X-Region': '${user_config.region} ${DEPLOY_REGION}' };
  await files({ [join(root, '.claude-plugin/plugin.json')]: { name: 'demo', mcpServers: { demo: { type: 'http', url, headers } } } });
  const raw = '${TEST_VALUE_0000}';
  const resolved = { Authorization: 'Bearer ' + raw, 'X-Region': 'east region-control' };
  const server = { name: 'plugin:demo:demo', status: 'failed', scope: 'dynamic', source: 'plugin', config: { type: 'http', url, headers: resolved } };
  const { instance, directory } = await openTestInstance(t, [reporting([resolved.Authorization, raw, resolved['X-Region']].join(' | '), {}, [server])],
    { env: { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), HEADER_PART: raw, DEPLOY_REGION: 'region-control' } });
  const published = await publishedTurn(instance, directory);
  assert.ok(published.includes('upstream said [REDACTED] | [REDACTED] | east region-control here'), around(published));
});
