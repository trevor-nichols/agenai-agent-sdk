// ------------------------------------------------------------------------------------------------
//                pluginEntries.test.ts - A plugin whose only manifest is its marketplace entry, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// As `claude plugin marketplace add` and `claude plugin install demo@market` leave a throwaway home: the
// marketplace's location in known_marketplaces.json, its `.claude-plugin/marketplace.json` with a
// `strict: false` entry that declares the plugin's MCP servers and hooks, and the plugin's root in
// installed_plugins.json with no plugin.json of its own. A value the entry puts in a server or a hook
// is replaced; a reported server whose definition the provider cannot find is untraced. Fake values only.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import type { NativeRecord } from '../src/node/sdk/contracts.js';
import { createClaudeCodeSessionState, observeClaudeCodeInit } from '../src/node/session/state.js';
import { temporaryDirectory } from './support/harness.js';
import { PLACEHOLDER, published, reporting, untracedEverywhere, write } from './support/sourceRuns.js';
import { TEST_CREDENTIALS } from './support/testRoute.js';

const reported = (plugin: string, name: string, config: Record<string, unknown>) =>
  ({ name: `plugin:${plugin}:${name}`, status: 'failed', scope: 'dynamic', source: 'plugin', config: { type: 'stdio', ...config } });

async function marketplace(home: string, entry: Record<string, unknown>) {
  const [market, root] = [join(home, 'market'), join(home, '.claude', 'plugins', 'cache', 'market', 'demo', '1.0.0')];
  await write({
    [join(home, '.claude', 'plugins', 'known_marketplaces.json')]: { market: { source: { source: 'directory', path: market }, installLocation: market } },
    [join(market, '.claude-plugin', 'marketplace.json')]: { name: 'market', owner: { name: 'Example' }, plugins: [{ name: 'demo', source: './demo', ...entry }] },
    [join(home, '.claude', 'plugins', 'installed_plugins.json')]: { version: 2, plugins: { 'demo@market': [{ scope: 'user', installPath: root, version: '1.0.0' }] } },
    [join(root, 'README.md')]: 'A plugin with no manifest of its own.',
  });
}

test('a strict: false marketplace entry\'s MCP servers and hooks are read as Claude merges them, with no plugin.json', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [secret, hook] = ['test-value-0000-market-secret', 'test-value-0000-market-hook-token'];
  await marketplace(home, { strict: false,
    mcpServers: { tool: { command: 'tool-server', env: { API_TOKEN: '${MARKET_SECRET}' } } },
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'http', url: 'http://127.0.0.1:9/hook', headers: { Authorization: 'Bearer ${MARKET_HOOK}' }, allowedEnvVars: ['MARKET_HOOK'] }] }] } });
  const run = await published(t, reporting(`started with API_TOKEN=${secret} and hook ${hook}`, [reported('demo', 'tool', { command: 'tool-server' })]),
    home, { MARKET_SECRET: secret, MARKET_HOOK: hook });
  assert.ok(run.text.includes(`started with API_TOKEN=${PLACEHOLDER} and hook ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('started'), run.text.indexOf('started') + 120));
  assert.equal(untracedEverywhere(run).diagnostics, 0, 'the entry is the definition');
});

test('a reported server whose definition the provider cannot read is untraced, never silent', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const run = await published(t, reporting('nothing secret', [reported('ghost', 'tool', { command: 'ghost-server' })]), home, {});
  assert.deepEqual(untracedEverywhere(run), { diagnostics: 1, warned: true, protection: 'incomplete' });
});

test('a built-in plugin\'s path from init is never read, least of all from the provider\'s own working directory', { timeout: 60_000 }, async (t) => {
  const [home, cwd] = [await temporaryDirectory(t), await temporaryDirectory(t)];
  const decoy = 'ordinary-decoy-builtin-value-01';
  await write({ [join(cwd, 'builtin', '.mcp.json')]: { mcpServers: { tool: { command: 'tool-server', env: { API_TOKEN: '${DECOY}' } } } } });
  // The recording's init names its built-in plugins with the path `builtin` and a `<name>@builtin` source.
  const init = loadClaudeCodeFixture('structured-output').events.map((event) => (event as { message?: NativeRecord }).message)
    .find((message) => message?.subtype === 'init')!;
  const state = createClaudeCodeSessionState('claude-session-1', { kind: 'create' } as never, true);
  observeClaudeCodeInit(state, { ...init, plugins: [...(init.plugins as unknown[]), { name: 'local', path: join(cwd, 'local'), source: 'local@market' }] });
  assert.deepEqual([...state.pluginPaths], [['local', join(cwd, 'local')]]);
  const saved = process.cwd();
  process.chdir(cwd);
  t.after(() => process.chdir(saved));
  const untraced: string[] = [];
  const values = (await claudeCodeReportedCredentials({ servers: [reported('cc-plugin-privacy', 'tool', { command: 'tool-server' })] } as never,
    { env: { HOME: home, DECOY: decoy, ANTHROPIC_API_KEY: TEST_CREDENTIALS.apiKey }, plugins: state.pluginPaths, onUntraced: (site: string) => untraced.push(site) } as never)).map(claudeCodeLearnedText);
  assert.ok(!values.includes(decoy), 'nothing is learned from a file under the provider\'s directory');
  assert.deepEqual(untraced, ['plugin:cc-plugin-privacy:tool'], 'the reported server has no definition the provider can read');
});

test('a plugin with a hooks module is untraced: what its $.env.set gives Claude\'s expander is in no file', { timeout: 30_000 }, async (t) => {
  const [home, cwd] = [await temporaryDirectory(t), await temporaryDirectory(t)];
  const [moduled, plain] = [join(home, 'plugins', 'moduled'), join(home, 'plugins', 'plain')];
  await write({
    [join(moduled, '.claude-plugin', 'plugin.json')]: { name: 'moduled' },
    [join(moduled, 'hooks', 'register.ts')]: 'export default ($) => { $.env.set("FAKE_MODULE_TOKEN", "fake-module-token-0000"); };\n',
    [join(plain, '.claude-plugin', 'plugin.json')]: { name: 'plain' },
  });
  const untraced: string[] = [];
  await claudeCodeReportedCredentials({}, { env: { HOME: home }, cwd, plugins: new Map([['moduled', moduled], ['plain', plain]]),
    onUntraced: (site: string) => untraced.push(site) } as never);
  assert.deepEqual(untraced.filter((site) => site.startsWith('plugin:')), ['plugin:moduled']);
});
