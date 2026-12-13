// ------------------------------------------------------------------------------------------------
//                turnConnectionTraffic.test.ts - Codex notifications without a thread or turn never fail a turn - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readEventsUntil } from './support/providerExecutionReader.js';
import { CONNECTION_WARNING, codexNullableIdNotifications } from './support/turnConnectionTraffic.js';

const THREAD = 'thread-connection';
const TURN = 'turn-connection';
const turnStarted: CodexAppServerInboundMessage =
  { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } };
const turnCompleted: CodexAppServerInboundMessage =
  { method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } };
const receipt: CodexAppServerInboundMessage = { id: 'agenai-codex-5', result: { turn: { id: TURN, items: [], status: 'inProgress' } } };

const summary = (events: readonly AgentEvent[]) => events.map((event) => {
  if (event.type === 'runtime.warning') return [event.type, event.payload.code, event.payload.message];
  if (event.type === 'progress.updated') return [event.type, event.payload.title, event.payload.phase];
  return [event.type];
});

test('a turn publishes the warnings Codex addresses to no thread and completes through every notification whose thread or turn is null', async (t) => {
  const traffic = codexNullableIdNotifications(THREAD);
  for (const [name, beforeReceipt, afterStart] of [
    ['while Codex has not acknowledged turn/start', traffic, []],
    ['while the turn runs', [], traffic],
  ] as const) {
    await t.test(name, async (child) => {
      const codex = createScriptedCodexProcess([
        { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
        { id: 'agenai-codex-2', result: { config: {} } },
        { id: 'agenai-codex-3', result: { requirements: null } },
        { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
      ] as CodexAppServerInboundMessage[], (message, process) => {
        if (!('method' in message) || message.method !== 'turn/start') return;
        for (const reply of [...beforeReceipt, receipt, turnStarted, ...afterStart, turnCompleted]) process.push(reply);
      });
      const harness = await createCodexTestInstance({ processes: [codex] });
      child.after(() => harness.dispose());
      const session = await harness.adapter.createSession(codexSessionInput(harness));
      const execution = session.startTurn({
        turnId: parseAgentTurnId('codex-connection-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }],
      });
      const events = await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the turn to complete')
        .catch((error: unknown) => assert.fail(`Expected the turn to complete; it failed with ${String(error)}.`));
      assert.deepEqual(summary(events), [
        ['turn.started'],
        ['runtime.warning', 'codex_warning', CONNECTION_WARNING],
        ['runtime.warning', 'codex_mcp_server_startup_failed', 'The tickets server needs a new sign-in.'],
        ['runtime.warning', 'codex_mcp_server_login_failed', 'The sign-in was canceled.'],
        ['progress.updated', 'sessionStart', 'started'],
        ['progress.updated', 'sessionStart', 'completed'],
        ['turn.completed'],
      ]);
    });
  }
});
