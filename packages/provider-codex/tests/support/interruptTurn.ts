// ------------------------------------------------------------------------------------------------
//                interruptTurn.ts - A running Codex turn through the public registry session, with its interrupt control and the late reports it makes - Dependencies: codexHarness, providerExecutionReader
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexProviderOptions } from '../../src/node/index.js';
import { createScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './codexHarness.js';
import { readEventsUntil } from './providerExecutionReader.js';

const threadId = 'thread-teardown';
const nativeTurn = 'turn-teardown';
const turnId = parseAgentTurnId('codex-teardown-turn');
const running = { id: nativeTurn, items: [], status: 'inProgress' };
const started = { method: 'turn/started', params: { threadId, turn: running } };

/** Codex's refusal of an interrupt once its turn has ended. */
export const noActiveTurn = { code: -32600, message: 'No active turn to interrupt.' };
/** The one late report each native settlement of a departed interrupt makes. */
export const interruptReports = { answer: 'codex_call_answered_after_wait', refusal: 'codex_call_refused_after_wait', exit: 'codex_call_unanswered_at_exit' } as const;
export const completed = (status: string) => ({ method: 'turn/completed', params: { threadId, turn: { id: nativeTurn, items: [], status, error: null } } });

/** A session whose turn Codex is running (or, with `holdStart`, has not yet answered), and every `codex_call_*` report in order. */
export async function openTurn(t: TestContext, input: Readonly<{ holdStart?: boolean; limits?: CodexProviderOptions['limits'] }> = {}) {
  const reports: { reason: string; operation: unknown }[] = [];
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: threadId } } },
    ...(input.holdStart ? [] : [{ id: 'agenai-codex-5', result: { turn: running } }, started]),
  ]);
  const harness = await createCodexTestInstance({ processes: [codex], options: { ...(input.limits ? { limits: input.limits } : {}), onDiagnostic(diagnostic) {
    if (diagnostic.reasonCode.startsWith('codex_call_')) reports.push({ reason: diagnostic.reasonCode, operation: diagnostic.operation });
  } } });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] });
  if (!input.holdStart) await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the turn to start');
  assert.ok(session.interruption.kind === 'supported');
  const control = session.interruption;
  const interrupt = (signal: AbortSignal) => Promise.resolve(control.interruptTurn({ turnId, signal, reason: 'user_requested' }));
  const writes = (method = 'turn/interrupt') => codex.sentMessages.flatMap((message) =>
    'method' in message && 'id' in message && message.method === method ? [message.id] : []);
  return { codex, execution, interrupt, reports, session, writes };
}
