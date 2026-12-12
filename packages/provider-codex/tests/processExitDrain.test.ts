// ------------------------------------------------------------------------------------------------
//                processExitDrain.test.ts - What Codex wrote before it exited is read before the exit fails it - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { EventEmitter } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';

import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readEventsUntil, readOutputsEnd } from './support/providerExecutionReader.js';
import { createProtocolSessionProcess, protocolTurn, startNativeTurn, waitUntil } from './support/protocolSession.js';

const HOME = '/home/codex-exit-drain';
const THREAD = 'thread-exit-drain';
const TURN = 'turn-exit-drain';

test('the last lines Codex wrote before exiting reach the turn, then its exit is reported once', async (t) => {
  const diagnostics: ProviderDiagnostic[] = [];
  const codex = createProtocolSessionProcess({
    threadId: THREAD,
    onTurnStart(process, id) {
      startNativeTurn(process, id, THREAD, TURN);
      setImmediate(() => {
        // Node reports the exit while the pipe still holds the turn's last lines.
        (process.process as unknown as EventEmitter).emit('exit', 0, null);
        process.push({ method: 'item/completed', params: {
          threadId: THREAD, turnId: TURN, completedAtMs: 1_763_577_000_000,
          item: { type: 'agentMessage', id: 'msg-exit-drain', text: 'All tests pass.' },
        } });
        process.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } });
        process.exit(0);
      });
    },
  });
  const harness = await createCodexTestInstance({
    processes: [codex], configuration: { env: { HOME } },
    options: { onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
  });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));

  const execution = session.startTurn(protocolTurn('codex-exit-drain-turn'));
  const events = await readEventsUntil(execution.outputs, (event) => event.type.startsWith('turn.') && event.type !== 'turn.started',
    'the turn to end');
  await readOutputsEnd(execution.outputs);

  assert.deepEqual(events.map((event) => event.type), ['turn.started', 'content.delta', 'item.completed', 'turn.completed']);
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), ['All tests pass.']);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.completed'
    ? [[event.providerRefs?.itemId, event.payload.itemKind, event.payload.status]]
    : []), [['msg-exit-drain', 'assistant_message', 'completed']]);
  await waitUntil(() => diagnostics.length > 0, 'the exit diagnostic');
  assert.deepEqual(diagnostics, [{
    reasonCode: 'codex_app_server_process_exited', exitCode: 0, signal: null, stderrBytes: 0,
    harnessLogs: [join(HOME, '.codex', 'log')],
  }]);
});
