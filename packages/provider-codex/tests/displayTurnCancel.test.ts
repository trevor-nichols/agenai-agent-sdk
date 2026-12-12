// ------------------------------------------------------------------------------------------------
//                displayTurnCancel.test.ts - A cancel's outcome never carries Codex's refusal text past the display module - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';

const TURN_ID = parseAgentTurnId('codex-display-cancel-turn');
/** Codex's refusal of `turn/start`, quoting what it was given. */
const REFUSAL = { code: -32_603, message: 'turn/start failed: upstream rejected sk-synthetic-refusal-0123456789abcdef' };

test("a turn canceled while Codex refuses its turn/start fails the cancel without Codex's refusal text", async (t) => {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-display-cancel' } } },
  ] as CodexAppServerInboundMessage[]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] });
  void execution.outputs[Symbol.asyncIterator]().next().catch(() => undefined);
  await waitUntil(() => codex.sentMessages.some((message) => 'method' in message && message.method === 'turn/start'), 'turn/start');
  assert.ok(session.interruption.kind === 'supported');
  const outcome = Promise.resolve(session.interruption.interruptTurn({ turnId: TURN_ID, reason: 'user_requested' }));

  codex.push({ id: 'agenai-codex-5', error: REFUSAL });
  assert.deepEqual(await settleWithin(outcome, 'the cancel outcome'), {
    status: 'failed',
    error: {
      code: 'codex_turn_interrupt_unavailable',
      message: 'Codex refused to start the turn being canceled.',
      category: 'unknown',
      recovery: { kind: 'unknown' },
    },
  });
});
