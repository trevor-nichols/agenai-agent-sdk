// ------------------------------------------------------------------------------------------------
//                processGroupTeardown.test.ts - Codex and every tool process it starts end with it (macOS and Linux) - Dependencies: codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { chmod, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentInstanceId, parseAgentProviderConversationId, parseAgentProviderKey, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import { createCodexProviderDriver } from '../src/node/index.js';
import { createCodexScriptResponder, createCodexScriptState } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

// ------------------------------------------------------------------------------------------------
//                A real Codex stand-in with a tool process
// ------------------------------------------------------------------------------------------------

/** A tool Codex starts that ignores SIGTERM and appends to its heartbeat file while it runs. */
const TOOL = "process.on('SIGTERM', () => {}); setInterval(() => require('node:fs').appendFileSync(process.argv[1], '.'), 10);";

/**
 * Starts a tool in Codex's process group and, like Codex's shell tools, one in a process group of its own; then relays
 * stdio to the test's socket, so the test answers as Codex. Like Codex, it ends its shell tools' groups and exits at
 * the end of its input; it exits 7 if the test hangs up.
 */
const APP_SERVER = `
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
const [socketPath, heartbeat] = process.argv.slice(2);
const beat = (name) => heartbeat + '.' + name + '.' + process.pid;
const tool = spawn(process.execPath, ['-e', ${JSON.stringify(TOOL)}, beat('group')], { stdio: 'ignore' });
const shellTool = spawn(process.execPath, ['-e', ${JSON.stringify(TOOL)}, beat('shell')], { stdio: 'ignore', detached: true });
process.stdin.once('end', () => {
  process.kill(-shellTool.pid, 'SIGKILL');
  process.exit(0);
});
const socket = connect(socketPath, () => {
  socket.write(JSON.stringify({ hello: {
    pid: process.pid, toolPid: tool.pid, heartbeat: beat('group'), shellToolPid: shellTool.pid, shellHeartbeat: beat('shell'),
  } }) + '\\n');
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});
socket.on('close', () => process.exit(7));
`;

interface CodexProcessRecord {
  readonly pid: number;
  readonly toolPid: number;
  readonly heartbeat: string;
  readonly shellToolPid: number;
  readonly shellHeartbeat: string;
  readonly socket: Socket;
}

interface ToolsOptions {
  readonly onDiagnostic?: (diagnostic: ProviderDiagnostic) => void;
  readonly requestTimeoutMs?: number;
  /** Codex runs a turn at once and never answers the close's `thread/settings/update`. */
  readonly holdRestore?: true;
}

async function codexWithTools(t: TestContext, options: ToolsOptions = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'codex-group-')));
  const socketPath = join(directory, 'codex.sock');
  const processes: CodexProcessRecord[] = [];
  const restoreReceived = Promise.withResolvers<void>();
  const state = createCodexScriptState();
  const server = createServer((socket) => {
    const respond = createCodexScriptResponder({}, state);
    createInterface({ input: socket }).on('line', (line) => {
      const message = JSON.parse(line) as { hello?: Omit<CodexProcessRecord, 'socket'> };
      if (message.hello) {
        processes.push({ ...message.hello, socket });
        return;
      }
      const frame = JSON.parse(line) as { id?: unknown; method?: string; params?: { threadId?: string } };
      if (options.holdRestore && frame.method === 'turn/start') {
        const turn = { id: 'native-turn', items: [], status: 'inProgress' };
        const threadId = frame.params?.threadId;
        for (const reply of [{ id: frame.id, result: { turn } }, { method: 'turn/started', params: { threadId, turn } },
          { method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } }]) socket.write(`${JSON.stringify(reply)}\n`);
        return;
      }
      if (options.holdRestore && frame.method === 'thread/settings/update') {
        restoreReceived.resolve();
        return;
      }
      for (const answer of respond(frame as never)) {
        // The resumed thread reports what the session finds, so the close has a policy to return.
        const reported = options.holdRestore && frame.method === 'thread/resume' && 'result' in answer
          ? { ...answer, result: { ...(answer.result as object), approvalPolicy: 'on-request', model: 'gpt-6.1-sol', reasoningEffort: 'medium' } }
          : answer;
        socket.write(`${JSON.stringify(reported)}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  await writeFile(join(directory, 'app-server.mjs'), APP_SERVER);
  const binaryPath = join(directory, 'codex');
  const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  await writeFile(binaryPath, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(directory, 'app-server.mjs'))} ${quote(socketPath)} ${quote(join(directory, 'heartbeat'))}\n`);
  await chmod(binaryPath, 0o755);

  const registry = await createAgentProviderRegistry({
    drivers: [createCodexProviderDriver({
      limits: {
        terminationGracePeriodMs: 1_000, terminationKillWaitMs: 2_000,
        ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
      },
      ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
    })],
    definitions: [{
      providerKey: parseAgentProviderKey('codex'),
      instanceId: parseAgentInstanceId('codex-group'),
      driverConfiguration: { binaryPath, catalogWorkingDirectory: directory, env: { HOME: directory, CODEX_HOME: join(directory, '.codex') } },
    }],
  });
  t.after(async () => {
    for (const { pid, toolPid, shellToolPid } of processes) for (const leftover of [pid, toolPid, shellToolPid]) {
      try { process.kill(leftover, 'SIGKILL'); } catch { /* already gone */ }
    }
    await registry.dispose().catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  });
  return { adapter: registry.requireInstance(parseAgentInstanceId('codex-group')).adapter, directory, processes, restoreReceived: restoreReceived.promise };
}

// ------------------------------------------------------------------------------------------------
//                Heartbeats
// ------------------------------------------------------------------------------------------------

const beats = async (path: string) => (await stat(path).catch(() => ({ size: 0 }))).size;

async function untilBeating(path: string, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (await beats(path) < 3) {
    if (Date.now() >= deadline) assert.fail(`${what} never ran`);
    await delay(10);
  }
}

async function untilStopped(path: string, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (let before = await beats(path); ;) {
    await delay(100);
    const now = await beats(path);
    if (now === before) return;
    if (Date.now() >= deadline) assert.fail(`${what} still runs`);
    before = now;
  }
}

/** Nothing appends to the heartbeat any more: the process that wrote it no longer runs. */
async function assertStopped(path: string, what: string): Promise<void> {
  await delay(50);
  const before = await beats(path);
  await delay(200);
  assert.equal(await beats(path), before, `${what} still runs`);
}

async function untilExited(pid: number, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) assert.fail(`${what} still runs`);
    await delay(20);
  }
}

function assertExited(pid: number): void {
  assert.throws(() => process.kill(pid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH');
}

// ------------------------------------------------------------------------------------------------
//                Tests
// ------------------------------------------------------------------------------------------------

test('closing a session ends its Codex and every tool process Codex started, even one that ignores SIGTERM', async (t) => {
  const { adapter, directory, processes } = await codexWithTools(t);
  const session = await adapter.createSession(codexSessionInput({ workingDirectory: directory }));
  const [probe, codex] = processes;
  assert.ok(probe && codex, 'readiness and the session each ran their own Codex');
  await assertStopped(probe.heartbeat, "the readiness probe's tool");
  assertExited(probe.pid);
  await untilBeating(codex.heartbeat, "the session's tool");

  await session.close({ reason: 'other' });

  assertExited(codex.pid);
  await assertStopped(codex.heartbeat, "the session's tool");
});

test('closing a session first lets Codex end the shell tools it started in process groups of their own', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const { adapter, directory, processes } = await codexWithTools(t, { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } });
  const session = await adapter.createSession(codexSessionInput({ workingDirectory: directory }));
  const [probe, codex] = processes;
  assert.ok(probe && codex, 'readiness and the session each ran their own Codex');
  await assertStopped(probe.shellHeartbeat, "the readiness probe's shell tool");
  await untilBeating(codex.shellHeartbeat, "the session's shell tool");

  await session.close({ reason: 'other' });

  assertExited(codex.pid);
  await assertStopped(codex.shellHeartbeat, "the session's shell tool");
  assert.deepEqual(diagnostics, []);
});

test('a close whose restore Codex never answers returns at its deadline, and in its grace Codex still ends its shell tools', { timeout: 15_000 }, async (t) => {
  const { adapter, directory, processes, restoreReceived } = await codexWithTools(t, { requestTimeoutMs: 400, holdRestore: true });
  assert.equal(adapter.resumption.kind, 'supported');
  const session = await adapter.resumption.resumeSession({
    ...codexSessionInput({ workingDirectory: directory }),
    configuration: codexTestConfiguration('deadline', { approval_policy: 'codex-default' }),
    binding: { conversationId: parseAgentProviderConversationId('deadline-thread') },
  });
  const codex = processes[1];
  assert.ok(codex);
  await untilBeating(codex.shellHeartbeat, "the session's shell tool");
  await applySelection(session, 'approval_policy', 'never');
  await settleWithin(Array.fromAsync(session.startTurn({
    turnId: parseAgentTurnId('deadline-restore'), parts: [{ type: 'text', text: 'Continue.' }], interactionMode: 'default',
  }).outputs), 'the turn', 2_000);

  const began = performance.now();
  const closing = Promise.resolve(session.close({ reason: 'other' }));
  await settleWithin(restoreReceived, 'the restore to reach Codex', 2_000);
  await settleWithin(closing, 'close', 2_500);
  const elapsed = performance.now() - began;

  // Codex's shutdown goes on after the close returned, with its whole grace: at the end of its input it ends the shell
  // tools' group and exits, and the tool left in its own group gets SIGTERM, then SIGKILL.
  await untilExited(codex.pid, 'Codex');
  await untilStopped(codex.shellHeartbeat, "the session's shell tool");
  await untilStopped(codex.heartbeat, "the session's tool");
  assert.ok(elapsed < 400 + 400, `the close took ${Math.round(elapsed)} ms of its 400 ms deadline`);
});

test('a Codex that exits on its own takes its tool processes with it and reports its exit once', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const { adapter, directory, processes } = await codexWithTools(t, { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } });
  await adapter.createSession(codexSessionInput({ workingDirectory: directory }));
  const codex = processes[1];
  assert.ok(codex);
  await untilBeating(codex.heartbeat, "the session's tool");

  codex.socket.destroy();

  await untilStopped(codex.heartbeat, "the session's tool");
  assertExited(codex.pid);
  assert.deepEqual(diagnostics, [{
    reasonCode: 'codex_app_server_process_exited', exitCode: 7, signal: null, stderrBytes: 0,
    harnessLogs: [join(directory, '.codex', 'log')],
  }]);
});
