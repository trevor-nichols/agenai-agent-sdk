// ------------------------------------------------------------------------------------------------
//                diagnostics.test.ts - Codex process failures reach onDiagnostic once, stderr is counted and never kept (D34, P37) - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import type { CodexInstanceConfiguration } from '../src/index.js';
import type { CodexProviderOptions } from '../src/node/index.js';
import { CodexAppServerProcessTransportError } from '../src/node/processTransport.js';
import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import {
  canonicalEvents,
  completeNativeTurn,
  createProtocolSessionProcess,
  protocolTurn,
  startNativeTurn,
  waitUntil,
} from './support/protocolSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const HOME = '/home/codex-diagnostics';
const SECRET = 'sk-proj-diagnostics-7f3a9c';
const STDERR = `Error: OPENAI_API_KEY=${SECRET} was rejected — retrying\n`;
const MIB = 1_024 * 1_024;

/** A session's Codex: each turn starts, then `act` plays what Codex does next. */
function sessionCodex(threadId: string, act: (codex: ScriptedCodexProcess, turnId: string) => void): ScriptedCodexProcess {
  return createProtocolSessionProcess({
    threadId,
    onTurnStart(codex, id, turn) {
      startNativeTurn(codex, id, threadId, `turn-${turn}`);
      act(codex, `turn-${turn}`);
    },
  });
}

/** Once the provider has read the turn's start, Codex writes a credential to stderr and exits 3. */
const crashingCodex = (threadId: string) => sessionCodex(threadId, (codex) => setImmediate(() => {
  codex.writeStderr(STDERR);
  codex.exit(3);
}));

async function diagnosedInstance(t: TestContext, processes: readonly ScriptedCodexProcess[], input: {
  readonly configuration?: CodexInstanceConfiguration;
  readonly options?: Omit<CodexProviderOptions, 'spawn'>;
} = {}) {
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = await createCodexTestInstance({
    processes, configuration: { env: { HOME }, ...input.configuration },
    options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); }, ...input.options },
  });
  t.after(() => harness.dispose());
  return { diagnostics, harness };
}

const runTurn = async (session: Pick<AgentProviderSession, 'startTurn'>, turnId: string) =>
  canonicalEvents(await Array.fromAsync(readProviderOutputs(session.startTurn(protocolTurn(turnId)).outputs)));

/** The turn fails with Codex's process failure, whose diagnostics are exactly these (never stderr or stdout text). */
function processFailure(reasonCode: string, diagnostics: Record<string, unknown>) {
  return (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProcessTransportError);
    assert.equal(error.reasonCode, reasonCode);
    assert.deepEqual(error.diagnostics, diagnostics);
    return true;
  };
}

// ------------------------------------------------------------------------------------------------
//                Process Failures
// ------------------------------------------------------------------------------------------------

test('a Codex that exits on its own fails only its session and reports one diagnostic without its stderr text', async (t) => {
  const completing = sessionCodex('thread-healthy', (codex, turnId) => completeNativeTurn(codex, 'thread-healthy', turnId));
  const { diagnostics, harness } = await diagnosedInstance(t, [crashingCodex('thread-crash'), completing]);
  const failing = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-diagnostics-crash' }));
  const healthy = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-diagnostics-healthy' }));

  await assert.rejects(runTurn(failing, 'codex-crashing-turn'), processFailure('codex_app_server_process_exited', {
    exitCode: 3, signal: null, stderrBytes: Buffer.byteLength(STDERR),
  }));
  assert.equal((await runTurn(healthy, 'codex-healthy-turn')).at(-1)?.type, 'turn.completed');

  assert.deepEqual(diagnostics, [{
    reasonCode: 'codex_app_server_process_exited', exitCode: 3, signal: null,
    stderrBytes: Buffer.byteLength(STDERR), harnessLogs: [join(HOME, '.codex', 'log')],
  }]);
  assert.equal(JSON.stringify(diagnostics).includes(SECRET), false);
});

test('a Codex process the provider closes reports no diagnostic', async (t) => {
  const codex = sessionCodex('thread-closed', (process, turnId) => completeNativeTurn(process, 'thread-closed', turnId));
  const { diagnostics, harness } = await diagnosedInstance(t, [codex]);
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  assert.equal((await runTurn(session, 'codex-closed-turn')).at(-1)?.type, 'turn.completed');

  await session.close({ reason: 'other' });
  assert.equal(codex.killed(), true);
  assert.deepEqual(diagnostics, []);
});

test('a broken JSON line on stdout reports one invalid-stdout diagnostic without the line, logged under homePath', async (t) => {
  const line = `not-json ${SECRET}`;
  const codex = sessionCodex('thread-broken', (process) => setImmediate(() => process.writeStdout(`${line}\n`)));
  const { diagnostics, harness } = await diagnosedInstance(t, [codex], { configuration: { homePath: '/srv/codex-home' } });
  const session = await harness.adapter.createSession(codexSessionInput(harness));

  await assert.rejects(runTurn(session, 'codex-broken-turn'),
    processFailure('codex_app_server_invalid_stdout', { lineBytes: Buffer.byteLength(line) }));
  assert.equal(codex.killed(), true);
  assert.deepEqual(diagnostics, [{
    reasonCode: 'codex_app_server_invalid_stdout', exitCode: null, signal: null, stderrBytes: 0, harnessLogs: ['/srv/codex-home/log'],
  }]);
});

test('an onDiagnostic callback that throws changes nothing about the failure it observed', async (t) => {
  const escaped: unknown[] = [];
  const record = (error: unknown) => { escaped.push(error); };
  process.on('uncaughtException', record);
  process.on('unhandledRejection', record);
  t.after(() => {
    process.off('uncaughtException', record);
    process.off('unhandledRejection', record);
  });
  let calls = 0;
  const { harness } = await diagnosedInstance(t, [crashingCodex('thread-throwing-observer')], {
    options: { onDiagnostic: () => { calls += 1; throw new Error('The diagnostic sink is down.'); } },
  });
  const session = await harness.adapter.createSession(codexSessionInput(harness));

  await assert.rejects(runTurn(session, 'codex-throwing-observer-turn'), processFailure('codex_app_server_process_exited', {
    exitCode: 3, signal: null, stderrBytes: Buffer.byteLength(STDERR),
  }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(escaped, []);
});

// ------------------------------------------------------------------------------------------------
//                Stderr
// ------------------------------------------------------------------------------------------------

const CHUNKS = [Buffer.from('warning: refreshing models\n'), Buffer.from([0xff, 0x00, 0xfe, 0x0a]), Buffer.from(STDERR)];

/** A session whose Codex writes `CHUNKS` to stderr during its turn and then completes it. */
async function turnWithStderr(t: TestContext, stderr: CodexProviderOptions['stderr']) {
  const codex = sessionCodex('thread-stderr', (process, turnId) => {
    for (const chunk of CHUNKS) process.writeStderr(chunk);
    completeNativeTurn(process, 'thread-stderr', turnId);
  });
  const { harness } = await diagnosedInstance(t, [codex], { options: { stderr } });
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  return runTurn(session, 'codex-stderr-turn');
}

test("stderr 'inherit' writes every byte Codex writes to stderr to this process's stderr", async (t) => {
  const inherited: Buffer[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    inherited.push(Buffer.from(chunk));
    return true;
  }) as typeof process.stderr.write;
  let events;
  try {
    events = await turnWithStderr(t, 'inherit');
  } finally {
    process.stderr.write = write;
  }
  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(Buffer.concat(inherited), Buffer.concat(CHUNKS));
});

test('a stderr callback receives every byte Codex writes to stderr, raw', async (t) => {
  const received: Buffer[] = [];
  const events = await turnWithStderr(t, (chunk) => { received.push(Buffer.from(chunk)); });
  assert.equal(events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(Buffer.concat(received), Buffer.concat(CHUNKS));
});

test('a Codex writing 1 MiB to stderr still completes its turn, and every byte is counted', async (t) => {
  const codex = sessionCodex('thread-noisy', (process, turnId) => {
    for (let index = 0; index < 16; index += 1) process.writeStderr(Buffer.alloc(MIB / 16, 0x61));
    completeNativeTurn(process, 'thread-noisy', turnId);
  });
  const { diagnostics, harness } = await diagnosedInstance(t, [codex]);
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  assert.equal((await runTurn(session, 'codex-noisy-turn')).at(-1)?.type, 'turn.completed');

  codex.exit(3);
  await waitUntil(() => diagnostics.length > 0, 'the exit diagnostic');
  assert.deepEqual(diagnostics.map(({ reasonCode, stderrBytes }) => [reasonCode, stderrBytes]), [
    ['codex_app_server_process_exited', MIB],
  ]);
});
