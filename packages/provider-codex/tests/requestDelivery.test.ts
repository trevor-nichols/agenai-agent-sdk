// ------------------------------------------------------------------------------------------------
//                requestDelivery.test.ts - Request resolution receipts from the reply's write - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, parseAgentTurnId, type AgentRequestId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { providerOutputIterator, readProviderOutputs } from './support/providerExecutionReader.js';

const THREAD = 'thread-delivery';
const TURN = 'turn-delivery';
const opening: readonly CodexAppServerInboundMessage[] = [
  { id: 'agenai-codex-1', result: {} },
  { id: 'agenai-codex-2', result: { config: {} } },
  { id: 'agenai-codex-3', result: { requirements: null } },
  { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
  { id: 'agenai-codex-5', result: { turn: { id: TURN, status: 'inProgress' } } },
  { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
  { id: 'approval-1', method: 'item/commandExecution/requestApproval', params: {
    threadId: THREAD, turnId: TURN, itemId: 'command-1', command: 'pnpm test', availableDecisions: ['accept', 'decline', 'cancel'],
  } },
] as CodexAppServerInboundMessage[];
const resolved = { method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: 'approval-1' } } as CodexAppServerInboundMessage;
const completed = { method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } } as CodexAppServerInboundMessage;

const isReply = (message: CodexAppServerOutboundMessage) => !('method' in message) && 'id' in message && message.id === 'approval-1';

function accept(requestId: AgentRequestId) {
  return { resolution: {
    requestKind: 'approval' as const, requestId, disposition: 'selected' as const, optionId: parseAgentApprovalOptionId('accept'),
  } };
}

/** A session whose turn is waiting on Codex's command approval. */
async function waitingTurn(t: test.TestContext, codex: ScriptedCodexProcess) {
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn({
    turnId: parseAgentTurnId('codex-delivery-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }],
  });
  const waiting = await Array.fromAsync(readProviderOutputs(execution.outputs));
  const opened = waiting.find((output) => output.kind === 'event' && output.event.type === 'request.opened');
  assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
  return { execution, requestId: opened.event.payload.request.requestId };
}

function eventTypes(outputs: readonly AgentProviderOutput[]): readonly string[] {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []);
}

test('an answer is delivered once its write to Codex completes, without waiting for Codex or the turn', async (t) => {
  const codex = createScriptedCodexProcess(opening);
  const { execution, requestId } = await waitingTurn(t, codex);

  assert.deepEqual(await execution.resolveRequest(accept(requestId)), { status: 'delivered' });
  assert.deepEqual(codex.sentMessages.filter(isReply), [{ id: 'approval-1', result: { decision: 'accept' } }]);

  codex.push(resolved);
  codex.push(completed);
  const rest = await Array.fromAsync(readProviderOutputs(execution.outputs));
  // Codex's own resolution of an answered request is not a withdrawal.
  assert.deepEqual(eventTypes(rest).filter((type) => type.startsWith('request.') || type === 'turn.completed'), ['turn.completed']);
});

test('a request Codex resolves before the reply finishes writing is not reported delivered', async (t) => {
  const release = Promise.withResolvers<void>();
  const codex = createScriptedCodexProcess(opening, (message) => isReply(message) ? release.promise : undefined);
  const { execution, requestId } = await waitingTurn(t, codex);

  const receipt = execution.resolveRequest(accept(requestId));
  codex.push(resolved);
  const reader = providerOutputIterator(execution.outputs);
  const withdrawn = await reader.next();
  assert.ok(!withdrawn.done && withdrawn.value.kind === 'event' && withdrawn.value.event.type === 'request.unavailable');
  release.resolve();

  const result = await receipt;
  assert.equal(result.status, 'delivery_uncertain');
  assert.equal(result.status === 'delivery_uncertain' ? result.error.code : null, 'codex_request_delivery_uncertain');
});

test('a reply whose write fails is not reported delivered', async (t) => {
  const codex = createScriptedCodexProcess(opening, (message) => isReply(message) ? Promise.reject(new Error('EPIPE')) : undefined);
  const { execution, requestId } = await waitingTurn(t, codex);

  const result = await execution.resolveRequest(accept(requestId));
  assert.equal(result.status, 'delivery_uncertain');
});
