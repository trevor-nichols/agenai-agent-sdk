// ------------------------------------------------------------------------------------------------
//                processStreamErrors.test.ts - An error on Codex's process or its pipes fails the session once - Dependencies: processInstance, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { once, type EventEmitter } from 'node:events';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createCodexProcessInstance } from './support/processInstance.js';
import { readOutputsEnd } from './support/providerExecutionReader.js';
import { protocolTurn, waitUntil } from './support/protocolSession.js';

interface CodexFailure {
  readonly fail: (codex: ScriptedCodexProcess) => void | Promise<void>;
  readonly reasonCode: string;
  readonly exitCode?: number;
}

const processError = (codex: ScriptedCodexProcess) => {
  (codex.process as unknown as EventEmitter).emit('error', new Error('EIO'));
};

const FAILURES: Record<string, CodexFailure> = {
  "Codex's stdout errors": {
    fail: (codex) => { codex.process.stdout.destroy(new Error('read EIO')); }, reasonCode: 'codex_app_server_stdout_failed',
  },
  "Codex's stderr errors": {
    fail: (codex) => { codex.process.stderr.destroy(new Error('read EIO')); }, reasonCode: 'codex_app_server_stderr_failed',
  },
  "Codex's stdin errors": {
    fail: (codex) => { codex.process.stdin.destroy(new Error('write EPIPE')); }, reasonCode: 'codex_app_server_stdin_failed',
  },
  "Codex's stderr errors, then its stdout": {
    fail: (codex) => {
      codex.process.stderr.destroy(new Error('read EIO'));
      codex.process.stdout.destroy(new Error('read EIO'));
    },
    reasonCode: 'codex_app_server_stderr_failed',
  },
  'the Codex process errors twice': {
    fail: (codex) => { processError(codex); processError(codex); }, reasonCode: 'codex_app_server_process_error',
  },
  "Codex's stdout errors after Codex exited": {
    async fail(codex) {
      const exited = once(codex.process as unknown as EventEmitter, 'exit');
      codex.exit(3);
      await exited;
      codex.process.stdout.destroy(new Error('read EIO'));
    },
    reasonCode: 'codex_app_server_process_exited',
    exitCode: 3,
  },
};

/** Every exception nothing caught while the test ran. */
function collectUncaught(t: TestContext): unknown[] {
  const uncaught: unknown[] = [];
  const collect = (error: unknown) => { uncaught.push(error); };
  process.on('uncaughtException', collect);
  t.after(() => { process.off('uncaughtException', collect); });
  return uncaught;
}

/** A session whose Codex is holding a turn it never answers. */
async function sessionMidTurn(t: TestContext) {
  const codex = await createCodexProcessInstance(t, {
    spawn: (purpose) => ({
      kind: 'answer', skip: (message) => purpose === 'session' && 'method' in message && message.method === 'turn/start',
    }),
  });
  const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
  const execution = session.startTurn(protocolTurn('codex-stream-error-turn'));
  const outputsEnd = readOutputsEnd(execution.outputs);
  outputsEnd.catch(() => undefined);
  const sessionCodex = codex.spawned.find((spawn) => spawn.purpose === 'session')?.scripted;
  assert.ok(sessionCodex, 'the session ran its own Codex');
  await waitUntil(() => sessionCodex.sentMessages.some((message) => 'method' in message && message.method === 'turn/start'),
    'the turn to reach Codex');
  return { codex, session, sessionCodex, outputsEnd };
}

for (const [name, failure] of Object.entries(FAILURES)) {
  test(`when ${name} during a turn, the turn fails and onDiagnostic hears it once, never as an uncaught exception`, async (t) => {
    const uncaught = collectUncaught(t);
    const { codex, session, sessionCodex, outputsEnd } = await sessionMidTurn(t);

    await failure.fail(sessionCodex);

    await assert.rejects(outputsEnd, { reasonCode: failure.reasonCode });
    await session.close({ reason: 'other' });
    assert.deepEqual(codex.diagnostics, [{
      reasonCode: failure.reasonCode, exitCode: failure.exitCode ?? null, signal: null, stderrBytes: 0,
      harnessLogs: [join(codex.workingDirectory, '.codex', 'log')],
    }]);
    assert.deepEqual(uncaught, []);
  });
}

test('a Codex process that errors after its session closed reports nothing and is never an uncaught exception', async (t) => {
  const uncaught = collectUncaught(t);
  const { codex, session, sessionCodex, outputsEnd } = await sessionMidTurn(t);
  await session.close({ reason: 'other' });
  await assert.rejects(outputsEnd);

  processError(sessionCodex);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(codex.diagnostics, []);
  assert.deepEqual(uncaught, []);
});
