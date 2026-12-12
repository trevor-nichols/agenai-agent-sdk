// ------------------------------------------------------------------------------------------------
//                credentialSiteForms.test.ts - Plugin layouts and reference forms, learned as Codex loads them, through the public driver - Dependencies: credentialDifferential, pluginHome
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import test from 'node:test';

import type { CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { replay } from './support/credentialDifferential.js';
import { configRead, messageTurn, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { AGENT_MCP_SCHEMA, AGENT_PLUGIN_SCHEMA, pluginHome } from './support/pluginHome.js';
import { createSeamsInstance, recordedCodex } from './support/seamsInstance.js';
import { mergeConfiguration } from './support/substitutionCensus.js';

const UNSET = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as { config: Record<string, unknown> };

/** What one turn publishes when its agent message says `text`, under `config` and with `env` in Codex's environment. */
async function published(config: Record<string, unknown>, env: Readonly<Record<string, string>>, text: string): Promise<string> {
  const run = await replay({
    env, policy: true, answers: { 'config/read': configRead(() => config) }, turnsByPrompt: { forms: messageTurn([text]) },
  }, async (codex) => (await playTurn(codex, 'forms')).published);
  return Object.values(streams(run.published)).join('');
}

function assertShown(shown: string, learned: readonly string[], ordinary: readonly string[]) {
  assert.deepEqual(learned.filter((value) => shown.includes(value)), [], shown);
  assert.deepEqual(ordinary.filter((value) => !shown.includes(value)), [], shown);
}

const http = (name: string, fields: Record<string, unknown>) => ({ [name]: { url: `https://census.example.com/${name}`, ...fields } });
const version = (name: string) => ({ '.codex-plugin/plugin.json': { name: 'versioned', version: name },
  '.mcp.json': { mcpServers: http('versioned', { http_headers: { 'X-Api-Key': `test-value-0000-${name}-version-key` } }) } });

// ------------------------------------------------------------------------------------------------
//                Agent Plugins First
// ------------------------------------------------------------------------------------------------

test('an Agent Plugins plugin.json comes before a Codex manifest beside it, which only forwards env_vars into stdio servers of the same name', async (t) => {
  const agentMcp = { $schema: AGENT_MCP_SCHEMA, mcpServers: {
    agent_http: { type: 'streamable-http', url: 'https://census.example.com/agent', headers: { 'x-api-key': 'test-value-0000-agent-literal-key' } },
    agent_stdio: { type: 'stdio', command: 'census-server', env: { ROOT_TOKEN: '${PLUGIN_ROOT}/test-value-0000-root-token' } },
  } };
  const overlay = { agent_stdio: { command: 'ignored', env_vars: ['CENSUS_FORWARDED_TOKEN'], env: { OVERLAY_TOKEN: 'test-value-0000-overlay-env' } },
    ...http('codex_only', { http_headers: { 'X-Api-Key': 'test-value-0000-codex-only' } }) };
  const home = await pluginHome(t, {
    overlaid: { 'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'overlaid', version: '0.1.0' }, 'mcp.json': agentMcp,
      '.codex-plugin/plugin.json': { name: 'overlaid', version: '0.1.0', mcpServers: overlay } },
    beside: { 'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'beside', version: '0.1.0' },
      'mcp.json': { $schema: AGENT_MCP_SCHEMA, mcpServers: { beside_http: { type: 'streamable-http', url: 'https://census.example.com/beside', headers: { 'x-api-key': 'test-value-0000-beside-agent-key' } } } },
      '.claude-plugin/plugin.json': { name: 'beside', version: '0.1.0', mcpServers: http('claude_only', { http_headers: { 'X-Api-Key': 'test-value-0000-claude-only' } }) } },
  });
  const rootToken = `${await realpath(home.root('overlaid'))}/test-value-0000-root-token`;
  const learned = ['test-value-0000-agent-literal-key', rootToken, 'test-value-0000-forwarded', 'test-value-0000-beside-agent-key'];
  const ordinary = ['test-value-0000-overlay-env', 'test-value-0000-codex-only', 'test-value-0000-claude-only'];

  const shown = await published(home.config, { CODEX_HOME: home.codexHome, CENSUS_FORWARDED_TOKEN: 'test-value-0000-forwarded' }, `Plugins: ${[...learned, ...ordinary].join(', ')}.`);

  assertShown(shown, learned, ordinary);
});

test("an overlay's remote env_vars, which Codex drops, leave protection whole", async (t) => {
  const home = await pluginHome(t, { overlaid: { 'plugin.json': { $schema: AGENT_PLUGIN_SCHEMA, name: 'overlaid', version: '0.1.0' },
    'mcp.json': { $schema: AGENT_MCP_SCHEMA, mcpServers: { agent_stdio: { type: 'stdio', command: 'census-server' } } },
    '.codex-plugin/plugin.json': { name: 'overlaid', version: '0.1.0', mcpServers: { agent_stdio: { env_vars: [{ name: 'CENSUS_OVERLAY_REMOTE', source: 'remote' }] } } } } });
  const fixture = await createSeamsInstance({
    configuration: { homePath: home.codexHome, env: { PATH: '/usr/bin:/bin', HOME: home.home } },
    codex: (purpose) => purpose === 'probe'
      ? recordedCodex({ 'config/read': { result: { ...UNSET, config: { ...UNSET.config, ...home.config } } as CodexJsonValue } }) : undefined,
  });
  t.after(() => fixture.dispose());

  const readiness = await fixture.instance.checkReadiness();

  assert.equal(JSON.parse(JSON.stringify(readiness.diagnostics)).data.outputProtection, undefined);
});

// ------------------------------------------------------------------------------------------------
//                Manifest Paths And Versions
// ------------------------------------------------------------------------------------------------

test("a manifest's mcpServers Codex refuses falls back to .mcp.json, and a contained ./ path is read instead of it", async (t) => {
  const forms: Readonly<Record<string, unknown>> = { nodot: 'servers.json', nulled: null, parent: './sub/../servers.json', absolute: '/servers.json', numbered: 7, valid: './servers.json' };
  const plugins = Object.fromEntries(Object.entries(forms).map(([name, mcpServers]) => [name, {
    '.codex-plugin/plugin.json': { name, version: '0.1.0', mcpServers },
    '.mcp.json': { mcpServers: http('fallback', { http_headers: { 'X-Api-Key': `test-value-0000-${name}-fallback` } }) },
    'servers.json': { mcpServers: http('declared', { http_headers: { 'X-Api-Key': `test-value-0000-${name}-declared` } }) },
  }]));
  const home = await pluginHome(t, plugins);
  const read = (name: string) => name === 'valid' ? 'declared' : 'fallback';
  const learned = Object.keys(forms).map((name) => `test-value-0000-${name}-${read(name)}`);
  const ordinary = Object.keys(forms).map((name) => `test-value-0000-${name}-${read(name) === 'declared' ? 'fallback' : 'declared'}`);

  const shown = await published(home.config, { CODEX_HOME: home.codexHome }, `Paths: ${[...learned, ...ordinary].join(', ')}.`);

  assertShown(shown, learned, ordinary);
});

test('every cached version is learned, whichever one Codex loads (D59)', async (t) => {
  const home = await pluginHome(t, {
    versioned: { versions: { '0.2.0': version('0.2.0'), '0.10.0': version('0.10.0'), '0.10.0-rc.1': version('0.10.0-rc.1') } },
    pinned: { versions: { 'local': { ...version('local'), '.codex-plugin/plugin.json': { name: 'pinned', version: 'local' } }, 'zzz': version('zzz') } },
  });
  const learned = ['0.10.0', 'local', '0.2.0', '0.10.0-rc.1', 'zzz'].map((name) => `test-value-0000-${name}-version-key`);

  const shown = await published(home.config, { CODEX_HOME: home.codexHome }, `Versions: ${learned.join(', ')}.`);

  assertShown(shown, learned, []);
});

test("Codex's order is not total over semantic and other names, so every candidate is learned; a dot-led name is one Codex loads", async (t) => {
  const home = await pluginHome(t, {
    mixed: { versions: { '1.10.0': version('1.10.0'), '1.9.0': version('1.9.0'), '1.5': version('1.5') } },
    dotted: { versions: { '.beta': version('.beta') } },
  });
  const learned = ['1.10.0', '1.9.0', '1.5', '.beta'].map((name) => `test-value-0000-${name}-version-key`);

  const shown = await published(home.config, { CODEX_HOME: home.codexHome }, `Versions: ${learned.join(', ')}.`);

  assertShown(shown, learned, []);
});

test("a short documented credential keeps any length in a plugin's only cached version, and D59's floor in one of several Codex may not load", async (t) => {
  const secret = (name: string, value: string) => ({ '.codex-plugin/plugin.json': { name, version: '0.1.0' },
    '.mcp.json': { mcpServers: http(name, { oauth: { client_id: 'census-client', client_secret: value }, bearer_token_env_var: `${name.toUpperCase()}_BEARER` }) } });
  const home = await pluginHome(t, { single: secret('single', 'q7Zp9x'), several: { versions: { '0.1.0': secret('several', 'w3Kd8m'), '0.2.0': secret('several', 'r5Tn2v') } } });

  const shown = await published(home.config, { CODEX_HOME: home.codexHome, SINGLE_BEARER: 'b4Lq', SEVERAL_BEARER: 'h6Wy' }, 'Secrets: q7Zp9x, b4Lq, w3Kd8m, r5Tn2v, h6Wy.');

  assertShown(shown, ['q7Zp9x', 'b4Lq'], ['w3Kd8m', 'r5Tn2v', 'h6Wy']);
});

test('a root plugin.json that is not JSON is no Agent Plugins manifest, so the .codex-plugin beside it is read', async (t) => {
  const home = await pluginHome(t, { unparsed: { 'plugin.json': '{ not json', '.codex-plugin/plugin.json': { name: 'unparsed', version: '0.1.0' },
    '.mcp.json': { mcpServers: http('fallback', { http_headers: { 'X-Api-Key': 'test-value-0000-unparsed-fallback' } }) } } });

  const shown = await published(home.config, { CODEX_HOME: home.codexHome }, 'Plugin: test-value-0000-unparsed-fallback.');

  assertShown(shown, ['test-value-0000-unparsed-fallback'], []);
});

// ------------------------------------------------------------------------------------------------
//                References
// ------------------------------------------------------------------------------------------------

test("a ${NAME:-default} with a non-empty default is a literal Codex passes whole, so the server's value is replaced", async () => {
  const config = mergeConfiguration({}, { mcp_servers: { census_stdio: { command: 'census-server', env: {
    API_TOKEN: '${API_TOKEN:-test-value-0000-default-secret}', EMPTY_TOKEN: '${API_TOKEN:-}', LOG_LEVEL: '${LOG_LEVEL:-info}',
  } } } });

  const shown = await published(config, {}, 'Env: API_TOKEN=${API_TOKEN:-test-value-0000-default-secret}, ${API_TOKEN:-}, ${LOG_LEVEL:-info}.');

  assertShown(shown, ['test-value-0000-default-secret'], ['${API_TOKEN:-}', '${LOG_LEVEL:-info}']);
});

test("every empty reference form learns nothing, every non-empty default is a literal replaced printed alone, literal text beside a reference keeps the value whole, and a lower-case `$name` is text", async () => {
  const config = mergeConfiguration({}, { mcp_servers: { census_stdio: { command: 'census-server', env: {
    DASH_EMPTY_TOKEN: '${API_TOKEN-}', ASSIGN_EMPTY_TOKEN: '${API_TOKEN:=}', BARE_ASSIGN_EMPTY_TOKEN: '${API_TOKEN=}',
    CHECK_EMPTY_TOKEN: '${API_TOKEN:?}', BARE_CHECK_EMPTY_TOKEN: '${API_TOKEN?}', SCHEMED_TOKEN: 'Bearer ${API_TOKEN:=}',
    DASH_TOKEN: '${API_TOKEN-test-value-0000-dash-default}', ASSIGN_TOKEN: '${API_TOKEN:=test-value-0000-assign-default}',
    BARE_ASSIGN_TOKEN: '${API_TOKEN=test-value-0000-bare-assign-default}', DB_PASSWORD: 'test-value-0000-hunter2-0031 $ECRET',
    // A brace-less reference names an upper-case variable only: this is text.
    ROOT_PASSWORD: '$ecret0000literal', UPPER_PASSWORD: '$ROOT_SECRET',
  } } } });
  const empty = ['${API_TOKEN-}', '${API_TOKEN:=}', '${API_TOKEN=}', '${API_TOKEN:?}', '${API_TOKEN?}'];
  const defaults = ['test-value-0000-dash-default', 'test-value-0000-assign-default', 'test-value-0000-bare-assign-default'];
  const shown = await published(config, {}, `Empty: ${empty.join(', ')}, $ROOT_SECRET. Defaults alone: ${defaults.join(', ')}. Mixed: test-value-0000-hunter2-0031 $ECRET. Lower: $ecret0000literal.`);
  assertShown(shown, [...defaults, 'test-value-0000-hunter2-0031 $ECRET', '$ecret0000literal'], [...empty, '$ROOT_SECRET']);
});
