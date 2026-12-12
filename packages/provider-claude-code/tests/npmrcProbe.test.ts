// ------------------------------------------------------------------------------------------------
//                npmrcProbe.test.ts - The installed Claude Code reads no npm configuration (census, behaviour)
// ------------------------------------------------------------------------------------------------
// The executable embeds Bun's runtime, whose package manager reads `.npmrc` files and a keyfile they or
// the variables name, and Bun's own `bunfig.toml`. The census says Claude never reads them (tests/support/releases/2.1.328/
// ambient-stores.json, `tool.stores`): this runs the installed Claude Code (the SDK's bundled build, fake
// values only, its API pointed at a closed local port) through its startup, an MCP server's start and a
// turn, with every such file a FIFO, and watches each for a reader throughout. A FIFO opens for a
// non-blocking write only while a reader holds it open, so any read would be seen.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { confined } from './support/confinement.js';
import { CLAUDE_CODE_LOOPBACK_ENV } from './support/netGuard.js';
import { cleanUp, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';

const require = createRequire(import.meta.url);
type Query = AsyncIterator<unknown> & { initializationResult(): Promise<unknown>; close(): void };
const sdk = (() => { try { return require('@anthropic-ai/claude-agent-sdk') as { query(input: Record<string, unknown>): Query }; } catch { return undefined; } })();
const BUDGET_MS = 90_000;

test('no npm or Bun configuration file or keyfile is read through startup, an MCP server\'s start and a turn', { timeout: BUDGET_MS + 30_000 }, async (t) => {
  if (!sdk || process.platform === 'win32') return t.skip('The SDK installed no Claude Code for this platform.');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agen-ai-claude-npmrc-')));
  const running: { launch?: OwnedLaunch; query?: Query; watching: boolean } = { watching: true };
  t.after(() => cleanUp(
    () => { running.watching = false; },
    () => running.query?.close(),
    () => running.launch?.kill('SIGKILL'),
    () => running.launch?.ended(),
    () => removeAfterClose([running.launch], root),
  ));
  const [home, project] = [join(root, 'home'), join(root, 'project')];
  // npm's user, project and global configuration and its keyfile; Bun's own global and project configuration.
  const fifos = [join(home, '.npmrc'), join(project, '.npmrc'), join(home, 'user-npmrc'), join(home, 'global-npmrc'), join(home, 'npm-keyfile'),
    join(home, '.bunfig.toml'), join(project, 'bunfig.toml')];
  for (const path of [join(home, '.claude'), project]) await mkdir(path, { recursive: true });
  execFileSync('mkfifo', fifos);
  // The server ends with its stdin, as when Claude Code ends, so a run cut short leaves no process behind.
  await writeFile(join(root, 'server.cjs'), `require('fs').writeFileSync(${JSON.stringify(join(root, 'started'))}, '1'); process.stdin.on('end', () => process.exit(0)).resume();\n`);
  await writeFile(join(home, '.claude', '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true,
    mcpServers: { probe: { command: process.execPath, args: [join(root, 'server.cjs')] } } }));
  const readers = new Set<string>();
  const watch = (async () => {
    while (running.watching) {
      for (const path of fifos) {
        try {
          closeSync(openSync(path, constants.O_WRONLY | constants.O_NONBLOCK));
          readers.add(path.slice(root.length));
        } catch {
          // ENXIO: no reader holds it open.
        }
      }
      await delay(5);
    }
  })();
  const env = { PATH: process.env.PATH ?? '', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_API_KEY: 'sk-ant-api03-FAKE-npmrc-key-0000',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ...CLAUDE_CODE_LOOPBACK_ENV, CLAUDE_CODE_MAX_RETRIES: '0', NPM_CONFIG_USERCONFIG: fifos[2], npm_config_userconfig: fifos[2],
    NPM_CONFIG_GLOBALCONFIG: fifos[3], npm_config_keyfile: fifos[4] };
  const spawnClaudeCodeProcess = (spawned: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; signal: AbortSignal }) => {
    const launch = spawnOwned(...confined(spawned.command, spawned.args, undefined, { cwd: spawned.cwd, env: spawned.env, workspace: root }), { cwd: spawned.cwd, env: spawned.env, signal: spawned.signal, stdio: ['pipe', 'pipe', 'ignore'] });
    launch.child.on('error', () => undefined);
    running.launch = launch;
    return launch.child;
  };
  let initialized!: () => void;
  const ready = new Promise<void>((resolve) => { initialized = resolve; });
  async function* prompt() {
    await ready;
    yield { type: 'user', message: { role: 'user', content: 'Hello.' }, parent_tool_use_id: null, session_id: '' };
    await new Promise(() => undefined);
  }
  const query = sdk.query({ prompt: prompt(), options: { cwd: project, env, settingSources: ['user', 'project', 'local'], spawnClaudeCodeProcess } });
  running.query = query;
  let ended = false;
  void (async () => {
    try {
      for await (const frame of query as unknown as AsyncIterable<{ type?: string }>) if (frame.type === 'result') ended = true;
    } catch {
      // Closed.
    }
  })();
  await query.initializationResult();
  initialized();
  const started = Date.now();
  while (!(ended && existsSync(join(root, 'started')))) {
    if (Date.now() - started > BUDGET_MS) assert.fail(`timed out: the turn ${ended ? 'ended' : 'did not end'}, the MCP server ${existsSync(join(root, 'started')) ? 'started' : 'did not start'}`);
    await delay(50);
  }
  await delay(500);
  running.watching = false;
  await watch;
  assert.deepEqual([...readers], [], 'no npm or Bun configuration file was opened for reading');
});
