// ------------------------------------------------------------------------------------------------
//                configurationLoader.test.ts - The installed Claude Code's loader against the provider's observer
// ------------------------------------------------------------------------------------------------
// Differential (checklist 6): the installed Claude Code (the SDK's bundled build, no prompt, fake values
// only) loads each fixture tree in a throwaway HOME, and the provider's observer reads Claude's own
// report of it. For every server Claude reports, the observer finds its definition and expands it to
// exactly what Claude resolved, a stdio server's `env` to exactly what the started server received, and
// learns exactly the expected secrets. The trees cover settings at every scope, the user and local scopes,
// the project's `.mcp.json`, plugin MCP configs in each manifest form (valid and invalid), missing files,
// duplicate names, and each source enabled and disabled.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { claudeCodeConfiguredServers, claudeCodeServerDefinitions } from '../src/node/configurationFiles.js';
import { claudeCodeExpand } from '../src/node/expansion.js';
import { readClaudeCodeConfigurationReport } from '../src/node/configurationReport.js';
import { claudeCodeReportedCredentials } from '../src/node/configuredCredentials.js';
import { confined } from './support/confinement.js';
import { CLAUDE_CODE_LOOPBACK_ENV } from './support/netGuard.js';
import { cleanUp, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';

const require = createRequire(import.meta.url);
type Query = AsyncIterator<unknown> & { initializationResult(): Promise<unknown>; mcpServerStatus(): Promise<unknown>; getSettings(): Promise<unknown>; close(): void };
type Sdk = { query(input: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): Query };

interface Tree {
  readonly name: string;
  /** Path (relative to the tree's root: `home/`, `project/`, `plugins/<name>/`) to JSON. */
  readonly files: Readonly<Record<string, unknown>>;
  readonly settingSources: readonly string[];
  readonly plugins?: readonly string[];
  /** Stdio servers that must start (each records what it received). */
  readonly started: readonly string[];
  readonly secrets: readonly string[];
}

const ENV = { P_TOKEN: 'fake-loader-token-0001', P_ARG_KEY: 'fake-loader-arg-key-01', P_PASSWORD: 'fake-loader-password-1', P_REGION: 'eu-loader-region-1',
  P_EMPTY: '', P_PLUGIN_SECRET: 'fake-loader-plugin-01', P_USER_KEY: 'fake-loader-user-key-1' };

const recorder = (root: string, name: string, extra: readonly string[] = []) => ({ command: 'node', args: [join(root, 'server.cjs'), name, ...extra] });

function trees(root: string): Tree[] {
  const stdio = (name: string, extra: readonly string[], env: Record<string, string>) => ({ ...recorder(root, name, extra), env });
  const all: Tree = {
    name: 'every scope enabled',
    settingSources: ['user', 'project', 'local'],
    plugins: ['inline', 'beside', 'pointing', 'broken', 'both'],
    started: ['project-tool', 'local-tool', 'plugin-inline', 'plugin-beside', 'plugin-pointing', 'both-manifest', 'both-file', 'both-shared'],
    files: {
      'home/.claude/settings.json': { env: { ANTHROPIC_AUTH_TOKEN: 'fake-loader-settings-token', S_ONLY_TOKEN: 'fake-loader-settings-only' } },
      'project/.claude/settings.json': { enableAllProjectMcpServers: true },
      'project/.claude/settings.local.json': { env: { L_SETTING: 'local-value-0001' } },
      'project/.mcp.json': { mcpServers: {
        'project-http': { type: 'http', url: 'http://127.0.0.1:9/${P_REGION:-mcp}', headers: { Authorization: 'Bearer ${P_TOKEN}', 'X-Region': '${P_REGION}' } },
        'project-tool': stdio('project-tool', ['--key=${P_ARG_KEY}', '${P_UNSET}', '${P_EMPTY:-empty}', 'a${S_ONLY_TOKEN}b'],
          { DB_PASSWORD: '${P_PASSWORD}', LITERAL: 'literal-0001', UNSET: '${P_NOPE}', FALLBACK: '${P_NOPE:-fallback-0001}', EMPTY: '${P_EMPTY:-empty}' }),
      } },
      'home/.claude/.claude.json': { hasCompletedOnboarding: true, mcpServers: { 'user-sse': { type: 'sse', url: 'http://127.0.0.1:9/sse', headers: { 'X-Api-Key': '${P_USER_KEY}' } } },
        projects: { '<project>': { mcpServers: { 'local-tool': stdio('local-tool', ['${P_REGION}'], { SERVICE_TOKEN: '${P_TOKEN}' }) } } } },
      'plugins/inline/.claude-plugin/plugin.json': { name: 'inline', version: '0.0.1', mcpServers: { 'plugin-inline': stdio('plugin-inline', ['${CLAUDE_PLUGIN_ROOT}'], { PLUGIN_SECRET: '${P_PLUGIN_SECRET}' }) } },
      'plugins/beside/.claude-plugin/plugin.json': { name: 'beside', version: '0.0.1' },
      'plugins/beside/.mcp.json': { mcpServers: { 'plugin-beside': stdio('plugin-beside', [], { BESIDE_KEY: '${P_ARG_KEY}' }) } },
      'plugins/pointing/.claude-plugin/plugin.json': { name: 'pointing', version: '0.0.1', mcpServers: './servers.json' },
      'plugins/pointing/servers.json': { mcpServers: { 'plugin-pointing': stdio('plugin-pointing', [], { POINT_TOKEN: '${P_TOKEN}' }) } },
      // Claude merges a plugin's `.mcp.json` with its manifest's servers, the manifest winning a shared name.
      'plugins/both/.claude-plugin/plugin.json': { name: 'both', version: '0.0.1', mcpServers: {
        'both-manifest': stdio('both-manifest', [], { BOTH_MANIFEST_TOKEN: '${P_TOKEN}' }), 'both-shared': stdio('both-shared', ['manifest'], {}) } },
      'plugins/both/.mcp.json': { mcpServers: { 'both-file': stdio('both-file', [], { BOTH_FILE_KEY: '${P_ARG_KEY}' }),
        'both-shared': stdio('both-shared', ['file'], { SHARED_SECRET: 'fake-loader-shadowed-01' }) } },
      'plugins/broken/.claude-plugin/plugin.json': '{ not json',
      'plugins/broken/.mcp.json': { mcpServers: { 'plugin-broken': stdio('plugin-broken', [], {}) } },
    },
    // The project server's `Authorization` header keeps its whole value protected beside its token.
    secrets: ['fake-loader-settings-token', ENV.P_TOKEN, `Bearer ${ENV.P_TOKEN}`, ENV.P_ARG_KEY, ENV.P_PASSWORD, ENV.P_USER_KEY, ENV.P_PLUGIN_SECRET,
      'fake-loader-settings-only'],
  };
  return [all,
    // Claude loads a project's servers without enableAllProjectMcpServers too (they wait for approval), and the local definition of a
    // duplicate name wins: the shadowed user definition's key is not learned.
    { name: 'project servers not enabled, a duplicate name across scopes, local settings missing', settingSources: ['user', 'project', 'local'], started: ['dup'],
      files: {
        'project/.mcp.json': { mcpServers: { 'project-only': stdio('project-only', [], { ONLY_TOKEN: '${P_TOKEN}' }), dup: stdio('dup', ['project'], {}) } },
        'home/.claude/.claude.json': { hasCompletedOnboarding: true, mcpServers: { dup: stdio('dup', ['user'], { DUP_KEY: '${P_ARG_KEY}' }) },
          projects: { '<project>': { mcpServers: { dup: stdio('dup', ['local'], { DUP_PASSWORD: '${P_PASSWORD}' }) } } } },
      },
      secrets: [ENV.P_PASSWORD, ENV.P_TOKEN] },
    { name: 'only the user source enabled, no .claude.json', settingSources: ['user'], started: [],
      files: {
        'home/.claude/settings.json': { env: { ANTHROPIC_API_KEY: 'fake-loader-user-api-key-1' } },
        'project/.claude/settings.json': { env: { ANTHROPIC_AUTH_TOKEN: 'fake-loader-not-loaded-01' }, enableAllProjectMcpServers: true },
        'project/.mcp.json': { mcpServers: { skipped: { type: 'http', url: 'http://127.0.0.1:9/x', headers: { 'X-Api-Key': '${P_TOKEN}' } } } },
      },
      secrets: ['fake-loader-user-api-key-1'] },
  ];
}

const SERVER = `const fs = require('fs'), path = require('path');
const file = path.join(__dirname, 'record', process.argv[2] + '.json');
fs.writeFileSync(file + '.tmp', JSON.stringify({ argv: process.argv.slice(3), env: process.env }));
fs.renameSync(file + '.tmp', file);
setTimeout(() => process.exit(0), 300);`;

async function build(root: string, tree: Tree): Promise<Readonly<{ home: string; project: string; plugins: readonly string[] }>> {
  const project = join(root, 'project');
  await mkdir(join(root, 'record'), { recursive: true });
  await mkdir(join(project, '.claude'), { recursive: true });
  await mkdir(join(root, 'home', '.claude'), { recursive: true });
  await writeFile(join(root, 'server.cjs'), SERVER);
  for (const [path, value] of Object.entries(tree.files)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value).split('"<project>"').join(JSON.stringify(project)));
  }
  return { home: join(root, 'home'), project, plugins: (tree.plugins ?? []).map((name) => join(root, 'plugins', name)) };
}

async function received(root: string, names: readonly string[]): Promise<Map<string, { argv: string[]; env: Record<string, string> }>> {
  const found = new Map<string, { argv: string[]; env: Record<string, string> }>();
  for (const started = Date.now(); Date.now() - started < 8_000 && found.size < names.length; await delay(100)) {
    for (const name of names) {
      const file = join(root, 'record', `${name}.json`);
      if (!found.has(name) && existsSync(file)) found.set(name, JSON.parse(await readFile(file, 'utf8')));
    }
  }
  return found;
}

const sdk = (() => { try { return require('@anthropic-ai/claude-agent-sdk') as Sdk; } catch { return undefined; } })();

for (const tree of sdk ? trees('<root>') : []) {
  test(`the installed Claude Code and the observer agree: ${tree.name}`, { timeout: 60_000 }, async (t) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-loader-')));
    const running: { query?: Query; launch?: OwnedLaunch } = {};
    // Claude Code writes into the throwaway HOME until it exits, so the tree is removed only after.
    t.after(() => cleanUp(
      () => running.query?.close(),
      () => running.launch?.ended(),
      () => removeAfterClose([running.launch], root),
    ));
    const shaped = trees(root).find((entry) => entry.name === tree.name)!;
    const { home, project, plugins } = await build(root, shaped);
    const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_API_KEY: 'sk-ant-api03-FAKE-loader-key-0000', ...CLAUDE_CODE_LOOPBACK_ENV, ...ENV };
    async function* idle() { await new Promise(() => undefined); }
    const spawnClaudeCodeProcess = (spawned: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
      const launch = spawnOwned(...confined(spawned.command, spawned.args, undefined, { cwd: spawned.cwd, env: spawned.env, workspace: root }), { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal, stdio: ['pipe', 'pipe', 'ignore'] });
      launch.child.on('error', () => undefined);
      running.launch = launch;
      return launch.child;
    };
    const query = sdk!.query({ prompt: idle(), options: { cwd: project, env, settingSources: shaped.settingSources,
      plugins: plugins.map((path) => ({ type: 'local', path })), spawnClaudeCodeProcess } });
    running.query = query;
    await query.initializationResult();
    const servers = await received(root, shaped.started);
    const report = await readClaudeCodeConfigurationReport(query);
    assert.ok(report.servers && report.settingsEnv, 'Claude Code reports what it loaded');
    // The plugin roots the session's init names; Claude reports each plugin's servers as plugin:<plugin>:<server>.
    const place = { env, cwd: project, plugins: new Map(plugins.map((path) => [path.split('/').at(-1)!, path])) };
    const diverged: string[] = [];
    const learned = await claudeCodeReportedCredentials(report, { ...place, onDiverged: (name) => diverged.push(name) });
    assert.deepEqual(diverged, [], 'every reported server\'s definition expands to what Claude resolved');
    const inventory = await claudeCodeConfiguredServers(place);
    for (const server of report.servers) {
      const [found] = claudeCodeServerDefinitions(inventory, server);
      assert.ok(found || server.scope === 'dynamic' && server.source !== 'plugin', `${server.name} (${server.scope}/${server.source}) is found where its scope names`);
      const own = server.name.split(':').at(-1)!;
      const got = servers.get(own);
      if (!found || !got) continue;
      const scoped: Record<string, string | undefined> = { ...env, ...report.settingsEnv, ...found.env };
      for (const [name, value] of Object.entries(found.definition.env ?? {})) {
        assert.equal(claudeCodeExpand(String(value), scoped).text, got.env[name], `${own} env ${name}: the observer expands as Claude Code did`);
      }
    }
    assert.deepEqual([...shaped.started].filter((name) => !servers.has(name)), [], 'every server the tree enables started');
    assert.deepEqual([...new Set(learned.map(claudeCodeLearnedText))].sort(), [...shaped.secrets].sort());
  });
}

if (!sdk) test('the installed Claude Code and the observer agree', (t) => t.skip('The Claude Agent SDK is not installed.'));
