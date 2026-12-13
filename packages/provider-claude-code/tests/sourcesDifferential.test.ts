// ------------------------------------------------------------------------------------------------
//                sourcesDifferential.test.ts - The installed Claude Code starts a plugin's every MCP source as the provider reads it
// ------------------------------------------------------------------------------------------------
// The installed Claude Code (the SDK's bundled build, fake values only, its API pointed at a closed local
// port) loads a plugin whose manifest lists its MCP sources: a file beside it, a server written inline,
// and a local MCP bundle whose manifest overrides this platform's env and fills its directories and an
// option's default. What each server received (its argv and env) must be what the provider reads from
// the same files, its definitions must agree with Claude's report at every position, and the provider
// must learn exactly the values Claude delivered (never the env this platform's override replaced).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { readClaudeCodeConfigurationReport } from '../src/node/configurationReport.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { zipArchive } from './support/zip.js';
import { confined } from './support/confinement.js';
import { CLAUDE_CODE_LOOPBACK_ENV } from './support/netGuard.js';
import { cleanUp, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';

const require = createRequire(import.meta.url);
type Query = AsyncIterator<unknown> & { initializationResult(): Promise<unknown>; mcpServerStatus(): Promise<unknown>; getSettings(): Promise<unknown>; close(): void };
const sdk = (() => { try { return require('@anthropic-ai/claude-agent-sdk') as { query(input: Record<string, unknown>): Query }; } catch { return undefined; } })();

const VALUES = { FILED_VALUE: 'FAKE-sources-filed-value-01', INLINE_VALUE: 'FAKE-sources-inline-value1', OVERRIDE_VALUE: 'FAKE-sources-override-val1',
  BASE_VALUE: 'ordinary-sources-base-value' };
const OPTION = 'FAKE-sources-option-default';
/** Far beyond any delay load causes; reaching it is reported as a timeout, never as a difference. */
const BUDGET_MS = 240_000;

const recorder = (records: string) => `const fs = require('fs'), path = require('path');
fs.writeFileSync(path.join(${JSON.stringify(records)}, process.argv[2] + '.json'), JSON.stringify({ argv: process.argv.slice(2), env: process.env }));
setTimeout(() => process.exit(0), 300);`;

async function write(root: string, files: Record<string, unknown>) {
  for (const [path, value] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
}

test('the installed Claude Code starts a plugin\'s listed file, inline and bundle servers with what the provider reads and learns', { timeout: BUDGET_MS + 60_000 }, async (t) => {
  if (!sdk) return t.skip('The Claude Agent SDK is not installed.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-sources-')));
  const running: { query?: Query; launch?: OwnedLaunch } = {};
  t.after(() => cleanUp(
    () => running.query?.close(),
    () => running.launch?.ended(),
    () => removeAfterClose([running.launch], root),
  ));
  const [home, project, plugin, records] = [join(root, 'home'), join(root, 'project'), join(root, 'plugins', 'vault'), join(root, 'records')];
  const script = join(root, 'recorder.cjs');
  const manifest = { manifest_version: '0.3', name: 'tools', version: '1.0.0', description: 'Tools.', author: { name: 'Example' },
    server: { type: 'node', entry_point: 'server/index.js', mcp_config: { command: 'node',
      args: ['${__dirname}/server/index.js', 'bundle', '--home=${HOME}', '--documents=${DOCUMENTS}', '--slot=${user_config.workspace_slot}'],
      env: { API_TOKEN: '${BASE_VALUE}' }, platform_overrides: { [process.platform]: { env: { API_TOKEN: '${OVERRIDE_VALUE}' } } } } },
    user_config: { workspace_slot: { type: 'string', title: 'Slot', description: 'Slot.', sensitive: true, required: false, default: OPTION } } };
  await write(root, {
    'recorder.cjs': recorder(records),
    'project/CLAUDE.md': '# Project\n',
    'home/.claude/.claude.json': { hasCompletedOnboarding: true },
    'plugins/vault/.claude-plugin/plugin.json': { name: 'vault', version: '0.0.1', mcpServers: ['./servers.json',
      { inline: { command: 'node', args: [script, 'inline'], env: { API_TOKEN: '${INLINE_VALUE}' } } }, './tools.mcpb'] },
    'plugins/vault/servers.json': { mcpServers: { filed: { command: 'node', args: [script, 'filed'], env: { API_TOKEN: '${FILED_VALUE}' } } } },
    'plugins/vault/tools.mcpb': zipArchive({ 'manifest.json': JSON.stringify(manifest), 'server/index.js': recorder(records) }),
  });
  await mkdir(records, { recursive: true });
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_API_KEY: 'sk-ant-api03-FAKE-sources-key-000',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ...CLAUDE_CODE_LOOPBACK_ENV, ...VALUES };
  const spawnClaudeCodeProcess = (spawned: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
    const launch = spawnOwned(...confined(spawned.command, spawned.args, undefined, { cwd: spawned.cwd, env: spawned.env, workspace: root }), { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal, stdio: ['pipe', 'pipe', 'ignore'] });
    launch.child.on('error', () => undefined);
    running.launch = launch;
    return launch.child;
  };
  async function* prompt() {
    await new Promise(() => undefined);
    yield undefined as never;
  }
  const query = sdk.query({ prompt: prompt(), options: { cwd: project, env, settingSources: ['user', 'project', 'local'],
    plugins: [{ type: 'local', path: plugin }], spawnClaudeCodeProcess } });
  running.query = query;
  void (async () => { try { for await (const _ of query as unknown as AsyncIterable<unknown>) { /* drain Claude's frames */ } } catch { /* closed */ } })();
  await query.initializationResult();
  const names = ['filed', 'inline', 'bundle'];
  const started = Date.now();
  while (!names.every((name) => existsSync(join(records, `${name}.json`)))) {
    if (Date.now() - started > BUDGET_MS) {
      assert.fail(`timed out after ${BUDGET_MS / 1000} s waiting for Claude Code to start the plugin's servers (started: `
        + `${names.filter((name) => existsSync(join(records, `${name}.json`))).join(', ') || 'none'} of ${names.join(', ')}): a timeout, not a mapping difference`);
    }
    await delay(100);
  }
  const received = Object.fromEntries(await Promise.all(names.map(async (name) =>
    [name, JSON.parse(await readFile(join(records, `${name}.json`), 'utf8')) as { argv: string[]; env: Record<string, string> }] as const)));

  assert.equal(received.filed!.env.API_TOKEN, VALUES.FILED_VALUE, 'the listed file\'s server');
  assert.equal(received.inline!.env.API_TOKEN, VALUES.INLINE_VALUE, 'the server written inline');
  assert.equal(received.bundle!.env.API_TOKEN, VALUES.OVERRIDE_VALUE, 'the bundle\'s server takes this platform\'s override');
  assert.deepEqual(received.bundle!.argv, ['bundle', `--home=${home}`, `--documents=${join(home, 'Documents')}`, `--slot=${OPTION}`],
    'the bundle\'s directories and its option\'s default');

  const report = await readClaudeCodeConfigurationReport(query);
  const bundled = report.servers?.find((server) => server.name === 'plugin:vault:tools')?.config as { args?: string[] } | undefined;
  assert.match(bundled?.args?.[0] ?? '', /^\/.+\/server\/index\.js$/u, 'Claude reports where it extracted the bundle\'s server');
  const diverged: string[] = [];
  const untraced: string[] = [];
  const learned = new Set((await claudeCodeReportedCredentials(report, { env, cwd: project, plugins: new Map([['vault', plugin]]),
    onDiverged: (name) => diverged.push(name), onUntraced: (site) => untraced.push(site) })).map(claudeCodeLearnedText));
  assert.deepEqual(diverged, [], 'every definition the provider read agrees with Claude\'s report at every position');
  assert.deepEqual(untraced, [], 'nothing of the plugin is untraced');
  for (const delivered of [VALUES.FILED_VALUE, VALUES.INLINE_VALUE, VALUES.OVERRIDE_VALUE, OPTION]) assert.ok(learned.has(delivered), `${delivered} is learned`);
  assert.ok(!learned.has(VALUES.BASE_VALUE), 'the env this platform\'s override replaced reaches no server, so it is not learned');
});
