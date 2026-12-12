// ------------------------------------------------------------------------------------------------
//                adapterRequests.test.ts - Codex approvals answered exactly once through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, parseAgentTurnId, type AgentRequestId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import type { CodexAppServerInboundMessage, CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

function turnInput(turnSequence = 202, text = 'summarize the workspace') {
  return {
    turnId: parseAgentTurnId(`codex-turn-${turnSequence}`),
    interactionMode: 'default' as const,
    summary: text,
    parts: [{ type: 'text' as const, text }],
  };
}

function eventTypes(outputs: readonly AgentProviderOutput[]): readonly string[] {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []);
}

function openedRequestId(outputs: readonly AgentProviderOutput[]): AgentRequestId {
  const opened = outputs.find((output) => output.kind === 'event' && output.event.type === 'request.opened');
  assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
  return opened.event.payload.request.requestId;
}

function accept(requestId: AgentRequestId) {
  return { resolution: {
    requestKind: 'approval' as const, requestId, disposition: 'selected' as const, optionId: parseAgentApprovalOptionId('accept'),
  } };
}

const answers = (codex: ScriptedCodexProcess) => codex.sentMessages.filter((message) => 'result' in message);

async function waitForSentMethod(codex: ScriptedCodexProcess, method: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!codex.sentMessages.some((message) => 'method' in message && message.method === method)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${method}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// ------------------------------------------------------------------------------------------------
//                Requests
// ------------------------------------------------------------------------------------------------

test('Codex maps an approval and resolves the exact provider request once', { timeout: 10_000 }, async (t) => {
  for (const displayPolicy of [undefined, createRedactingDisplayPolicy()]) {
    const codex = createScriptedCodexProcess([
      { id: 'agenai-codex-1', result: {} },
      { id: 'agenai-codex-2', result: { config: {} } },
      { id: 'agenai-codex-3', result: { requirements: null } },
      { id: 'agenai-codex-4', result: { thread: { id: 'thr_123' } } },
      { id: 'agenai-codex-5', result: { turn: { id: 'turn_456', status: 'inProgress' } } },
      { method: 'turn/started', params: { threadId: 'thr_123', turn: { id: 'turn_456', items: [], status: 'inProgress' } } },
      { id: 'srv-approval-1', method: 'item/commandExecution/requestApproval', params: {
        threadId: 'thr_123', turnId: 'turn_456', itemId: 'cmd_1', reason: 'Run tests?', command: 'pnpm test',
        availableDecisions: ['accept', 'decline'], additionalPermissions: { apiKey: 'secret-value' },
      } },
    ]);
    const harness = await createCodexTestInstance({
      processes: [codex], ...(displayPolicy === undefined ? {} : { options: { displayPolicy } }),
    });
    t.after(() => harness.dispose());
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const execution = session.startTurn(turnInput());
    const waiting = await Array.fromAsync(readProviderOutputs(execution.outputs));
    assert.deepEqual(eventTypes(waiting), ['turn.started', 'item.started', 'artifact.referenced', 'request.opened', 'turn.state_changed']);
    const itemStarted = waiting.find((output) => output.kind === 'event' && output.event.type === 'item.started');
    const opened = waiting.find((output) => output.kind === 'event' && output.event.type === 'request.opened');
    assert.ok(itemStarted?.kind === 'event' && itemStarted.event.type === 'item.started');
    assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
    const request = opened.event.payload.request;
    assert.ok(request.requestKind === 'approval' && request.subject.kind !== 'plan');
    assert.equal(itemStarted.event.payload.itemId, request.subject.itemId);
    assert.deepEqual(request.options.map(({ optionId }) => optionId), ['accept', 'decline']);
    assert.equal(JSON.stringify(waiting).includes('secret-value'), false);

    assert.deepEqual(await execution.resolveRequest(accept(request.requestId)), { status: 'delivered' });
    const resolution = Array.fromAsync(readProviderOutputs(execution.outputs));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(codex.sentMessages.at(-1), { id: 'srv-approval-1', result: { decision: 'accept' } });
    codex.push({ method: 'item/started', params: { threadId: 'thr_123', turnId: 'turn_456', item: {
      id: 'cmd_1', type: 'commandExecution', status: 'inProgress', command: 'pnpm test',
    } } });
    assert.equal(session.steering.kind, 'supported');
    if (session.steering.kind !== 'supported') return;
    const steering = session.steering.steerTurn({
      turnId: turnInput().turnId, parts: [{ type: 'text', text: 'Also run the integration tests.' }],
    });
    await waitForSentMethod(codex, 'turn/steer');
    codex.push({ id: 'agenai-codex-6', result: { turnId: 'turn_456' } });
    const steer = codex.sentMessages.find((message) => 'method' in message && message.method === 'turn/steer');
    assert.ok(steer && 'params' in steer);
    codex.push({ method: 'item/completed', params: { threadId: 'thr_123', turnId: 'turn_456', item: {
      type: 'userMessage', id: 'steered-input', content: steer.params!.input!, clientId: steer.params!.clientUserMessageId!,
    } } });
    assert.deepEqual(await steering, { status: 'delivered' });
    codex.push({ method: 'turn/completed', params: { threadId: 'thr_123', turn: { id: 'turn_456', status: 'completed' } } });
    const resolved = await resolution;
    assert.deepEqual(eventTypes(resolved), ['item.updated', 'item.completed', 'item.completed', 'usage.observed', 'turn.completed']);
    const { itemId } = request.subject;
    const closed = resolved.flatMap((output) => output.kind === 'event' && output.event.type === 'item.completed'
      && output.event.payload.itemId === itemId ? [output.event.payload.status] : []);
    assert.deepEqual(closed, ['failed']);

    await assert.rejects(execution.resolveRequest(accept(request.requestId)), { code: 'request_resolution_mismatch' });
    assert.deepEqual(answers(codex), [{ id: 'srv-approval-1', result: { decision: 'accept' } }]);
    await session.close({ reason: 'other' });
  }
});

test('one Codex adapter isolates colliding native requests and rejects retired materialization responses', { timeout: 10_000 }, async (t) => {
  const approvalMessages = (threadId: string, nativeTurnId: string): CodexAppServerInboundMessage[] => [
    { id: 'agenai-codex-5', result: { turn: { id: nativeTurnId } } },
    { method: 'turn/started', params: { threadId, turn: { id: nativeTurnId, items: [], status: 'inProgress' } } },
    { id: 'srv-shared-approval', method: 'item/commandExecution/requestApproval', params: {
      threadId, turnId: nativeTurnId, itemId: 'shared-command', reason: 'Run tests?', command: 'pnpm test',
      availableDecisions: ['accept', 'decline'],
    } },
  ];
  // Closing reads Codex's own configuration to return the sandbox mode the session chose.
  const sessionProcess = (threadId: string, nativeTurnId: string) => createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: threadId } } },
    ...approvalMessages(threadId, nativeTurnId),
  ], (message, codex) => {
    if ('method' in message && 'id' in message && message.method === 'config/read' && message.id !== 'agenai-codex-2') {
      codex.push({ id: message.id, result: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as unknown as CodexJsonValue });
    }
    // Codex answers an interrupt and ends the turn it names, which a close with settings to restore sends first.
    if ('method' in message && 'id' in message && message.method === 'turn/interrupt') {
      codex.push({ id: message.id, result: {} });
      codex.push({ method: 'turn/completed', params: { threadId, turn: { id: nativeTurnId, items: [], status: 'interrupted' } } });
    }
  });
  const firstCodex = sessionProcess('thread-first', 'native-first');
  const secondCodex = sessionProcess('thread-second', 'native-second');
  const replacementCodex = sessionProcess('thread-first', 'native-replacement');
  const harness = await createCodexTestInstance({ processes: [firstCodex, secondCodex, replacementCodex] });
  t.after(() => harness.dispose());

  const first = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-session-101' }));
  const second = await harness.adapter.createSession(codexSessionInput(harness, { sessionId: 'codex-session-102' }));
  assert.equal(first.binding.conversationId, 'thread-first');
  assert.equal(second.binding.conversationId, 'thread-second');

  let firstExecution: AgentProviderTurnExecution = first.startTurn(turnInput(301));
  const secondExecution = second.startTurn(turnInput(302));
  const waiting = await Promise.all([firstExecution, secondExecution]
    .map((execution) => Array.fromAsync(readProviderOutputs(execution.outputs))));
  const requestIds = waiting.map(openedRequestId);
  assert.notEqual(requestIds[0], requestIds[1]);

  for (const [codex, execution, requestId, threadId, nativeTurnId] of [
    [firstCodex, firstExecution, requestIds[0]!, 'thread-first', 'native-first'],
    [secondCodex, secondExecution, requestIds[1]!, 'thread-second', 'native-second'],
  ] as const) {
    assert.deepEqual(await execution.resolveRequest(accept(requestId)), { status: 'delivered' });
    assert.deepEqual(answers(codex), [{ id: 'srv-shared-approval', result: { decision: 'accept' } }]);
    codex.push({ method: 'serverRequest/resolved', params: { threadId, requestId: 'srv-shared-approval' } });
    codex.push({ method: 'item/completed', params: { threadId, turnId: nativeTurnId, item: {
      id: 'shared-command', type: 'commandExecution', status: 'completed', exitCode: 0, command: 'pnpm test',
    } } });
    codex.push({ method: 'turn/completed', params: { threadId, turn: { id: nativeTurnId, status: 'completed' } } });
    assert.deepEqual(eventTypes(await Array.fromAsync(readProviderOutputs(execution.outputs))),
      ['item.completed', 'usage.observed', 'turn.completed']);
  }

  assert.equal(first.configuration.kind, 'selectable');
  if (first.configuration.kind !== 'selectable') return;
  await first.configuration.applyConfigurationSelection({ selection: {
    key: 'sandbox_mode', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'read-only' },
  } });
  assert.equal(firstCodex.killed(), false);
  firstExecution = first.startTurn(turnInput(303));
  const replacedWaiting = await Array.fromAsync(readProviderOutputs(firstExecution.outputs));
  assert.equal(firstCodex.killed(), true);
  assert.ok(eventTypes(replacedWaiting).includes('request.opened'));
  await assert.rejects(firstExecution.resolveRequest(accept(requestIds[0]!)), { code: 'request_resolution_mismatch' });
  assert.deepEqual(answers(replacementCodex), []);

  await first.close({ reason: 'other' });
  assert.equal(replacementCodex.killed(), true);
  assert.equal(secondCodex.killed(), false);
  await second.close({ reason: 'other' });
  assert.equal(secondCodex.killed(), true);
});
