// ------------------------------------------------------------------------------------------------
//                keychain.test.ts - Claude's macOS keychain, never read, untraced wherever the session may use it (checklist 6)
// ------------------------------------------------------------------------------------------------
// On macOS Claude keeps its secure storage in the login keychain and reads it before the file. The
// provider never reads it (the owner's ruling), so the keychain is untraced whenever the session may use
// what it holds: Claude's sign-in on the default route, a server Claude gives its OAuth provider or a
// claude.ai connector, a plugin's sensitive option. Off macOS there is no keychain. Fake values only.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import type { ClaudeCodeConfigurationReport } from '../src/node/configurationReport.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, writeFiles } from './support/ambientTurns.js';

const MAC = process.platform === 'darwin';
const KEY = 'sk-ant-api03-FAKE-0000-keychain-route-key';
const SIGN_IN = { credentials: 'harness-login' } as const;

test('the default harness-login route: on macOS the keychain is untraced, protection partial and the turn warned; off macOS nothing is', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const run = await ambientTurn(t, 'Paris.', home, {}, {}, { credentials: 'harness-login' });
  assert.deepEqual([run.untraced, run.protection, run.warned], MAC ? [1, 'incomplete', true] : [0, undefined, false]);
});

test('a key, a token or bare mode stands in for the sign-in, so nothing is untraced', { timeout: 120_000 }, async (t) => {
  const routes: readonly [string, Record<string, string>, Parameters<typeof ambientTurn>[5]][] = [
    ['an API key', {}, { credentials: { apiKey: KEY } }],
    ['ANTHROPIC_AUTH_TOKEN', { ANTHROPIC_AUTH_TOKEN: 'fake-token-0000-keychain-bearer' }, SIGN_IN],
    ['CLAUDE_CODE_OAUTH_TOKEN', { CLAUDE_CODE_OAUTH_TOKEN: 'fake-token-0000-keychain-oauth' }, SIGN_IN],
    ['bare mode', { CLAUDE_CODE_SIMPLE: '1' }, SIGN_IN],
  ];
  for (const [name, env, options] of routes) {
    const home = await temporaryDirectory(t);
    const run = await ambientTurn(t, 'Paris.', home, env, {}, options);
    assert.deepEqual([run.untraced, run.protection], [0, undefined], name);
  }
});

/** How many times the keychain is reported for `report` and `plugins`, on the API-key route. */
async function keychain(home: string, report: ClaudeCodeConfigurationReport, plugins: ReadonlyMap<string, string> = new Map()): Promise<number> {
  const sites: string[] = [];
  await claudeCodeReportedCredentials(report, { env: { HOME: home, ANTHROPIC_API_KEY: KEY }, cwd: home, configDir: join(home, '.claude'), plugins,
    onUntraced: (site) => sites.push(site) });
  return sites.filter((site) => site === 'claude:keychain').length;
}

test('a server Claude gives its OAuth provider, or a claude.ai connector, may use the keychain; one with the member\'s authorization or a local one does not', async (t) => {
  const home = await temporaryDirectory(t);
  const url = 'https://mcp.example.invalid/mcp';
  const servers: readonly [string, Record<string, unknown>, string, boolean][] = [
    ['HTTP', { type: 'http', url }, 'user', true],
    ['SSE', { type: 'sse', url }, 'user', true],
    ['claude.ai connector', { type: 'claudeai-proxy', url, id: 'fake-connector-0001' }, 'claudeai', true],
    ['HTTP with an authorization header', { type: 'http', url, headers: { authorization: 'Bearer fake-token-0000-member' } }, 'user', false],
    ['stdio', { type: 'stdio', command: 'fake-server' }, 'user', false],
  ];
  for (const [name, config, scope, uses] of servers) {
    assert.equal(await keychain(home, { servers: [{ name: 'tool', scope, config }] }), uses && MAC ? 1 : 0, name);
  }
});

test('a plugin declaring a sensitive option may use the keychain (its pluginSecrets); one whose options are all ordinary does not', async (t) => {
  const home = await temporaryDirectory(t);
  const plugin = (name: string, sensitive: boolean) => ({ [`plugins/${name}/.claude-plugin/plugin.json`]: { name,
    userConfig: { apiToken: { type: 'string', title: 'Token', sensitive }, region: { type: 'string', title: 'Region' } } } });
  await writeFiles(home, { ...plugin('deploy', true), ...plugin('lint', false) });
  assert.equal(await keychain(home, { servers: [] }, new Map([['deploy', join(home, 'plugins', 'deploy')]])), MAC ? 1 : 0, 'a sensitive option');
  assert.equal(await keychain(home, { servers: [] }, new Map([['lint', join(home, 'plugins', 'lint')]])), 0, 'ordinary options only');
});
