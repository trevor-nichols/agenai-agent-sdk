// ------------------------------------------------------------------------------------------------
//                installedCodexDrift.test.ts - The installed Codex as the oracle: plugin layouts, thread binding, its login store (opt-in) - Dependencies: installedPluginLoad, installedThreadBinding, installedConfigRead
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { installedAccount } from './support/installedConfigRead.js';
import { installedPluginLoad } from './support/installedPluginLoad.js';
import { installedThreadBinding } from './support/installedThreadBinding.js';
import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA } from './support/pluginHome.js';

const skip = process.env.AGEN_AI_CODEX_SCHEMA === '1' ? false : 'Set AGEN_AI_CODEX_SCHEMA=1 to compare with the installed Codex.';

type Fixture = Readonly<{
  cache: Readonly<Record<string, unknown>>;
  env?: Readonly<Record<string, string>>;
  /** Values Codex sends its servers, which the provider must learn; `root(version)` is the version's real path. */
  credentials: (root: (version: string) => string) => readonly string[];
  /** Values Codex never sends, which the provider must not learn. */
  ordinary: readonly string[];
  /** Values of a version Codex did not load, which the provider learns as it learns every cached version (D59). */
  candidates?: readonly string[];
  /** One value per cached version where Codex's order is not total: it sends exactly one, and the provider learns each (D59). */
  oneOf?: readonly string[];
}>;

const versions = (names: readonly string[]) => Object.fromEntries(names.flatMap((version) => [
  [`${version}/.codex-plugin/plugin.json`, { name: 'censusplug', version }],
  [`${version}/.mcp.json`, { mcpServers: http('versioned', `test-value-0000-${version}-version-key`) }],
]));
const manifest = (dir: string, mcpServers?: unknown) => ({ [`0.1.0/${dir}/plugin.json`]: { name: 'censusplug', version: '0.1.0', ...(mcpServers === undefined ? {} : { mcpServers }) } });
const http = (name: string, key: string) => ({ [name]: { url: `{{URL:${name}}}`, http_headers: { 'x-api-key': key } } });
const agent = (servers: Readonly<Record<string, unknown>>) => ({
  '0.1.0/plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'censusplug', version: '0.1.0' }, '0.1.0/mcp.json': { $schema: AGENT_MCP_SCHEMA, mcpServers: servers },
});
const AGENT_SERVERS = {
  agent_http: { type: 'streamable-http', url: '{{URL:agent}}', headers: { 'x-api-key': 'test-value-0000-agent-literal-key' } },
  agent_stdio: { type: 'stdio', command: 'node', args: ['{{SERVER}}'], env: { ROOT_TOKEN: '${PLUGIN_ROOT}/test-value-0000-root-token' } },
};

const PATH_FORMS: Readonly<Record<string, unknown>> = {
  'no ./': 'servers.json', 'empty': '', './ alone': './', 'a .. segment': './sub/../servers.json', 'absolute': '/servers.json', 'a backslash': '.\\servers.json',
  'null': null, 'an array': ['./servers.json'], 'a number': 7, 'a boolean': true, 'a contained ./ path': './servers.json', 'a missing ./ path': './missing.json',
};

const FIXTURES: Readonly<Record<string, Fixture>> = {
  'an Agent Plugins plugin.json with a .codex-plugin overlay': {
    cache: { ...agent(AGENT_SERVERS), ...manifest('.codex-plugin', {
      agent_stdio: { command: 'ignored', env_vars: ['CENSUS_FORWARDED_TOKEN'], env: { OVERLAY_TOKEN: 'test-value-0000-overlay-env' } },
      ...http('codex_only', 'test-value-0000-codex-only'),
    }) },
    env: { CENSUS_FORWARDED_TOKEN: 'test-value-0000-forwarded' },
    credentials: (root) => ['test-value-0000-agent-literal-key', `${root('0.1.0')}/test-value-0000-root-token`, 'test-value-0000-forwarded'],
    ordinary: ['test-value-0000-overlay-env', 'test-value-0000-codex-only'],
  },
  'an Agent Plugins plugin.json beside a .claude-plugin': {
    cache: { ...agent({ agent_http: AGENT_SERVERS.agent_http }), ...manifest('.claude-plugin', http('claude_only', 'test-value-0000-claude-only')) },
    credentials: () => ['test-value-0000-agent-literal-key'], ordinary: ['test-value-0000-claude-only'],
  },
  ...Object.fromEntries(Object.entries(PATH_FORMS).map(([name, form]): [string, Fixture] => {
    const read = name === 'a contained ./ path' ? 'declared' : name === 'a missing ./ path' ? 'none' : 'fallback';
    return [`a manifest mcpServers that is ${name}`, {
      cache: { ...manifest('.codex-plugin', form), '0.1.0/.mcp.json': { mcpServers: http('fallback', 'test-value-0000-fallback-key') },
        '0.1.0/servers.json': { mcpServers: http('declared', 'test-value-0000-declared-key') } },
      credentials: () => read === 'none' ? [] : [`test-value-0000-${read}-key`],
      ordinary: ['fallback', 'declared'].filter((file) => file !== read).map((file) => `test-value-0000-${file}-key`),
    }];
  })),
  'several cached versions': {
    cache: versions(['0.2.0', '0.10.0', '0.10.0-rc.1']),
    credentials: () => ['test-value-0000-0.10.0-version-key'], ordinary: [], candidates: ['test-value-0000-0.2.0-version-key', 'test-value-0000-0.10.0-rc.1-version-key'],
  },
  'a local version beside a name that sorts above it': {
    cache: versions(['local', 'zzz']),
    credentials: () => ['test-value-0000-local-version-key'], ordinary: [], candidates: ['test-value-0000-zzz-version-key'],
  },
  'semantic and other version names together, which Codex does not order totally': {
    cache: versions(['1.10.0', '1.9.0', '1.5']),
    credentials: () => [], ordinary: [], oneOf: ['1.10.0', '1.9.0', '1.5'].map((version) => `test-value-0000-${version}-version-key`),
  },
  'a dot-led version name': {
    cache: versions(['.beta']), credentials: () => ['test-value-0000-.beta-version-key'], ordinary: [],
  },
  'a root plugin.json that is not JSON beside a .codex-plugin': {
    cache: { '0.1.0/plugin.json': '{ not json', ...manifest('.codex-plugin'), '0.1.0/.mcp.json': { mcpServers: http('fallback', 'test-value-0000-fallback-key') } },
    credentials: () => ['test-value-0000-fallback-key'], ordinary: [],
  },
  'a stdio env with a non-empty ${NAME:-default}': {
    cache: { ...manifest('.codex-plugin'), '0.1.0/.mcp.json': { mcpServers: { defaulted: { command: process.execPath, args: ['{{SERVER}}'],
      env: { API_TOKEN: '${API_TOKEN:-test-value-0000-default-secret}', LOG_LEVEL: '${LOG_LEVEL:-info}' } } } } },
    credentials: () => ['${API_TOKEN:-test-value-0000-default-secret}'], ordinary: [],
  },
};

test('the installed Codex loads each plugin layout as the provider reads it, and sends exactly what the provider learned (AGEN_AI_CODEX_SCHEMA=1)', { skip }, async (t) => {
  for (const [name, fixture] of Object.entries(FIXTURES)) await t.test(name, async () => {
    const load = await installedPluginLoad(fixture.cache, fixture.env);

    assert.deepEqual(load.read, load.loaded, 'the servers Codex loads');
    for (const value of fixture.credentials(load.root)) assert.deepEqual([load.sent.includes(value), load.learned(value)], [true, true], value);
    for (const value of fixture.ordinary) assert.deepEqual([load.sent.includes(value), load.learned(value)], [false, false], value);
    for (const value of fixture.candidates ?? []) assert.deepEqual([load.sent.includes(value), load.learned(value)], [false, true], value);
    if (fixture.oneOf) {
      assert.equal(fixture.oneOf.filter((value) => load.sent.includes(value)).length, 1, `Codex sends one of ${fixture.oneOf.join(', ')}`);
      assert.deepEqual(fixture.oneOf.filter((value) => !load.learned(value)), [], 'the provider learns every cached version');
    }
  });
});

test("a running or resumed Codex thread keeps the approval policy and sandbox it was created with when config.toml changes, and only a new thread takes the change (AGEN_AI_CODEX_SCHEMA=1)", { skip }, async () => {
  assert.deepEqual(await installedThreadBinding(), {
    first: 'on-request', second: 'on-request', fresh: 'never', configured: { approval: 'never', sandbox: 'danger-full-access' },
    resumed: { approval: 'on-request', sandbox: 'readOnly', turn: 'on-request' },
  });
});

test('Codex reads its login from CODEX_HOME/auth.json under the default file store (AGEN_AI_CODEX_SCHEMA=1)', { skip }, async () => {
  assert.deepEqual(await installedAccount({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test-value-0000-auth-json' }), { type: 'apiKey' });
});

test('the installed Codex loads no plugin when features.plugins is off, so no remote catalog can add one (AGEN_AI_CODEX_SCHEMA=1)', { skip }, async () => {
  const cache = { ...manifest('.codex-plugin'), '0.1.0/.mcp.json': { mcpServers: http('plugged', 'test-value-0000-plugged-key') } };
  const [on, off] = await Promise.all([installedPluginLoad(cache), installedPluginLoad(cache, {}, '[features]\nplugins = false\n')]);

  assert.deepEqual([on.loaded, off.loaded, off.sent.includes('test-value-0000-plugged-key')], [['plugged'], [], false]);
});

test('the installed Codex takes CODEX_ACCESS_TOKEN ahead of a stored login, and an unparsable login as none (AGEN_AI_CODEX_SCHEMA=1)', { skip }, async () => {
  const stored = { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test-value-0000-auth-json' };
  const accounts = await Promise.all([
    installedAccount(stored),
    installedAccount(stored, '', { CODEX_ACCESS_TOKEN: 'test-value-0000-codex-access-token' }),
    installedAccount('{ not json'),
    installedAccount({ ...stored, tokens: 'not-an-object' }),
  ]);

  assert.deepEqual(accounts, [{ type: 'apiKey' }, null, null, null]);
});
