// ------------------------------------------------------------------------------------------------
//                spawnOwnership.test.ts - spawnClaudeCodeProcess as process ownership only (M11 decision)
// ------------------------------------------------------------------------------------------------
// The SDK hands the provider's spawner Anthropic's own launch; it must reach Claude Code unchanged, with
// the process's own pipes, Node's abort and kill semantics, and no wrapper in between.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { chmod, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

import { createClaudeCodeProcessOwner } from '../src/node/session/process.js';
import { sessionConfiguration, temporaryDirectory } from './support/harness.js';
import { readPeerLaunch, recordedCliFrames, writeClaudeCodePeer } from './support/peer.js';

type SpawnOptions = { command: string; args: string[]; cwd?: string; env: Record<string, string | undefined>; signal?: AbortSignal };
type Options = Record<string, unknown> & { spawnClaudeCodeProcess: (options: SpawnOptions) => unknown };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The real SDK, with what it hands the provider's spawner recorded (plus one undefined and one empty variable). */
async function recordingSdk() {
  const real = await import('@anthropic-ai/claude-agent-sdk');
  const handed: SpawnOptions[] = [];
  const intercept = (options: Options): Options => ({ ...options, spawnClaudeCodeProcess: (launch: SpawnOptions) => {
    const extended = { ...launch, env: { ...launch.env, MS011_UNDEFINED_VALUE: undefined, MS011_EMPTY_VALUE: '' } };
    handed.push(extended);
    return options.spawnClaudeCodeProcess(extended);
  } });
  const sdk = {
    query: (params: { prompt: never; options: Options }) => real.query({ ...params, options: intercept(params.options) as never }),
    startup: (params: { options: Options }) => real.startup({ ...params, options: intercept(params.options) as never }),
  };
  return { sdk, handed };
}

test('Anthropic\'s command, arguments, directory and environment reach Claude Code byte for byte, with no wrapper', { timeout: 30_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const peer = await writeClaudeCodePeer(directory, { frames: await recordedCliFrames('native-turn'), stderr: [] });
  const { sdk, handed } = await recordingSdk();
  const driver = createClaudeCodeProviderDriver({ sdk: async () => sdk as never, pathToClaudeCodeExecutable: peer.path,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...peer.environment } });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-spawn'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const session = await registry.requireInstance(definition.instanceId).adapter.createSession({
    sessionId: parseAgentSessionId('claude-spawn-1'), workingDirectory: directory, configuration: sessionConfiguration, onBindingCreated: () => undefined,
  });
  const launch = await readPeerLaunch(directory);
  await session.close({ reason: 'shutdown' });
  assert.equal(handed.length, 1);
  const given = handed[0]!;
  // The executable is the one M11-2 resolves, run directly by the provider's process: no shell, shim or substitute.
  assert.equal(given.command, peer.path);
  assert.equal(launch.script, peer.path);
  assert.equal(launch.ppid, process.pid);
  assert.deepEqual(launch.argv, given.args);
  assert.equal(launch.cwd, await realpath(given.cwd ?? process.cwd()));
  // Node's own spawn drops `undefined` values and nothing else; the provider's spawner does exactly that, in order.
  // The scripted peer sets two names inside itself: CoreFoundation adds __CF_USER_TEXT_ENCODING on macOS when
  // the environment lacks it, and Node always sets UV_USE_IO_URING=0 on Linux.
  const selfSet = (name: string) => (process.platform === 'darwin' && name === '__CF_USER_TEXT_ENCODING' && !(name in given.env))
    || (process.platform === 'linux' && name === 'UV_USE_IO_URING');
  assert.deepEqual(launch.env.filter(([name]) => !selfSet(name)),
    Object.entries(given.env).filter(([name, value]) => value !== undefined && !selfSet(name)));
  assert.ok(launch.env.some(([name, value]) => name === 'MS011_EMPTY_VALUE' && value === ''));
});

test('Claude Code\'s stderr bytes reach the application unchanged, invalid UTF-8 and split characters included', { timeout: 30_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const written = [Buffer.from('warn: caf\xc3', 'latin1'), Buffer.from('\xa9 \xff\xfe end\n', 'latin1')];
  const peer = await writeClaudeCodePeer(directory, { frames: await recordedCliFrames('native-turn'), stderr: written.map((chunk) => chunk.toString('base64')) });
  const received: Buffer[] = [];
  const driver = createClaudeCodeProviderDriver({ pathToClaudeCodeExecutable: peer.path, stderr: (chunk) => received.push(Buffer.from(chunk)),
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude'), ...peer.environment } });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-stderr'), driverConfiguration: {} };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  t.after(() => registry.dispose());
  const session = await registry.requireInstance(definition.instanceId).adapter.createSession({
    sessionId: parseAgentSessionId('claude-stderr-1'), workingDirectory: directory, configuration: sessionConfiguration, onBindingCreated: () => undefined,
  });
  await session.close({ reason: 'shutdown' });
  assert.deepEqual(Buffer.concat(received), Buffer.concat(written));
});

async function script(directory: string, name: string, body: string): Promise<string> {
  const path = join(directory, name);
  await writeFile(path, `#!/usr/bin/env node\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

test('stdin and stdout are the process\'s own pipes: bytes go through unfiltered', { timeout: 20_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const echo = await script(directory, 'echo', 'process.stdin.pipe(process.stdout);');
  const owner = createClaudeCodeProcessOwner({ stderr: () => undefined });
  const child = owner.spawn({ command: echo, args: [], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR! } } as never);
  const bytes = Buffer.from([0, 1, 0x7f, 0x80, 0xff, 0x0a, 0xc3, 0xa9, 0x0d, 0x0a]);
  const output: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
  child.stdin.end(bytes);
  await new Promise((resolve) => child.once('exit', resolve));
  assert.deepEqual(Buffer.concat(output), bytes);
  await owner.close();
});

test('the SDK\'s abort signal sends SIGTERM, as Node\'s spawn does for the SDK\'s default spawner', { timeout: 20_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const trap = await script(directory, 'trap', `const fs = require('node:fs');
process.on('SIGTERM', () => { fs.appendFileSync(process.argv[2], 'SIGTERM\\n'); process.exit(0); });
fs.appendFileSync(process.argv[2], 'ready\\n'); setInterval(() => undefined, 1000);`);
  const marks = async (file: string) => { try { return (await readFile(file, 'utf8')).trim().split('\n'); } catch { return []; } };
  const run = async (launch: (file: string, signal: AbortSignal) => { once: (event: 'exit', listener: () => void) => void }, file: string) => {
    const controller = new AbortController();
    const child = launch(file, controller.signal);
    while (!(await marks(file)).includes('ready')) await sleep(10);
    const exited = new Promise((resolve) => child.once('exit', () => resolve(undefined)));
    controller.abort();
    await exited;
    return marks(file);
  };
  const owner = createClaudeCodeProcessOwner({ stderr: () => undefined });
  const viaProvider = await run((file, signal) => owner.spawn({ command: trap, args: [file], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR! }, signal } as never),
    join(directory, 'provider.log'));
  const viaNode = await run((file, signal) => {
    const child = spawn(trap, [file], { stdio: ['pipe', 'pipe', 'pipe'], signal, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR! } });
    child.on('error', () => undefined);
    return child;
  }, join(directory, 'node.log'));
  assert.deepEqual(viaProvider, ['ready', 'SIGTERM']);
  assert.deepEqual(viaProvider, viaNode);
  await owner.close();
});

test('kill() answers as ChildProcess.kill does: true when delivered, false once the process has exited', { timeout: 20_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const idle = await script(directory, 'idle', 'setInterval(() => undefined, 1000);');
  const owner = createClaudeCodeProcessOwner({ stderr: () => undefined });
  const child = owner.spawn({ command: idle, args: [], env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR! } } as never);
  await sleep(200);
  assert.equal(child.killed, false);
  const exited = new Promise((resolve) => child.once('exit', () => resolve(undefined)));
  assert.equal(child.kill('SIGTERM'), true);
  assert.equal(child.killed, true);
  await exited;
  assert.equal(child.kill('SIGTERM'), false);
  await owner.close();
});

test('the installed SDK never acts on kill()\'s return value', () => {
  // The SDK decides escalation from exitCode and signalCode; a group signal refused after the leader exits cannot mislead it.
  const sdk = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
  const source = readFileSync(sdk.replace(/[^/]+$/u, 'sdk.mjs'), 'utf8');
  const sites = [...source.matchAll(/(.{0,12})\b[A-Za-z_$][\w$]*\.kill\("SIG[A-Z]+"\)/gu)].map((match) => match[1]!);
  assert.ok(sites.length > 0, 'the SDK still kills its process');
  for (const before of sites) assert.match(before, /(?:^|[;{},)]|else )\s*$/u, `kill()'s result is used after: ${before}`);
});
