// ------------------------------------------------------------------------------------------------
//                liveLifecycle.test.ts - Codex live process lifecycle through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

import { CodexAppServerProcessTransportError } from '../src/node/processTransport.js';
import type { CodexAppServerOutboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance, type CodexTestInstance } from './support/codexHarness.js';
import { providerOutputIterator, readProviderOutputs } from './support/providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Test Harness
// ------------------------------------------------------------------------------------------------

const ISO_NOW = '2026-07-05T20:00:00.000Z';
const THREAD_ID = 'thread-live-1';
const TEST_COMMAND = ['pnpm', '--filter', '@agen-ai/provider-codex', 'test'];

/** A Codex process that answers the handshake, configuration and thread opening, delegating later messages. */
function liveProcess(handle: (message: CodexAppServerOutboundMessage, codex: ScriptedCodexProcess) => void) {
  return createScriptedCodexProcess([], (message, codex) => {
    if ('method' in message && 'id' in message && message.method === 'initialize') {
      codex.push({ id: message.id, result: { version: 'codex-test-1.0.0' } });
    } else if ('method' in message && 'id' in message && message.method === 'config/read') {
      codex.push({ id: message.id, result: { config: {} } });
    } else if ('method' in message && 'id' in message && message.method === 'configRequirements/read') {
      codex.push({ id: message.id, result: { requirements: null } });
    } else if ('method' in message && 'id' in message && ['thread/start', 'thread/resume'].includes(message.method)) {
      codex.push({ id: message.id, result: { thread: { id: THREAD_ID } } });
    } else {
      handle(message, codex);
    }
  });
}

function turnStartId(message: CodexAppServerOutboundMessage): string | undefined {
  return 'method' in message && message.method === 'turn/start' && 'id' in message ? String(message.id) : undefined;
}

function completingTurn(nativeTurnId: string) {
  return liveProcess((message, codex) => {
    const id = turnStartId(message);
    if (id === undefined) return;
    codex.push({ id, result: { turn: { id: nativeTurnId, status: 'inProgress' } } });
    codex.push({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: nativeTurnId } } });
    codex.push({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: nativeTurnId, status: 'completed' } } });
  });
}

function turnInput(turnSequence = 202) {
  return {
    turnId: parseAgentTurnId(`codex-live-turn-${turnSequence}`),
    interactionMode: 'default' as const,
    summary: 'summarize the workspace',
    parts: [{ type: 'text' as const, text: 'summarize the workspace' }],
  };
}

function eventTypes(outputs: readonly AgentProviderOutput[]): readonly string[] {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []);
}

function transportFailure(reasonCode: string) {
  return (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProcessTransportError);
    assert.equal(error.reasonCode, reasonCode);
    assert.equal(JSON.stringify(error.diagnostics).includes('super-secret-token'), false);
    return true;
  };
}

/** The runtime retires a session whose turn failed after entry; its binding resumes in a fresh process. */
async function resumeAfterFailure(harness: CodexTestInstance, failed: AgentProviderSession) {
  assert.throws(() => failed.startTurn(turnInput(299)), { code: 'session_unusable' });
  await failed.close({ reason: 'other' });
  const { resumption } = harness.adapter;
  assert.equal(resumption.kind, 'supported');
  if (resumption.kind !== 'supported') throw new Error('Codex sessions must resume.');
  return resumption.resumeSession({ ...codexSessionInput(harness), binding: failed.binding });
}

function resumedExactThread(codex: ScriptedCodexProcess): boolean {
  return codex.sentMessages.some((message) => 'method' in message && message.method === 'initialize')
    && codex.sentMessages.some((message) => 'method' in message && message.method === 'thread/resume'
      && message.params?.threadId === THREAD_ID);
}

// ------------------------------------------------------------------------------------------------
//                Tests
// ------------------------------------------------------------------------------------------------

test('Codex live adapter pauses for approval and resumes through the same process', async (t) => {
  const codex = liveProcess((message, process) => {
    if (!('method' in message) && message.id === 'approval-1') {
      process.push({ method: 'serverRequest/resolved', params: { requestId: 'approval-1', threadId: THREAD_ID, turnId: 'turn-live-1' } });
      process.push({ method: 'item/agentMessage/delta', params: { delta: 'Approved and complete.', threadId: THREAD_ID, turnId: 'turn-live-1', itemId: 'message-live-1' } });
      process.push({ method: 'turn/completed', params: { threadId: THREAD_ID, turn: { id: 'turn-live-1', status: 'completed' } } });
      return;
    }
    const id = turnStartId(message);
    if (id === undefined) return;
    process.push({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: 'turn-live-1' } } });
    process.push({ method: 'item/started', params: { threadId: THREAD_ID, turnId: 'turn-live-1', item: {
      id: 'command-live-1', type: 'commandExecution', status: 'inProgress', command: TEST_COMMAND,
    } } });
    process.push({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: {
      reason: 'Run focused package tests?', command: TEST_COMMAND, threadId: THREAD_ID, turnId: 'turn-live-1', itemId: 'command-live-1',
    } });
    process.push({ id, result: { turn: { id: 'turn-live-1', status: 'waitingForInput' } } });
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn(turnInput());

  const waiting = await Array.fromAsync(readProviderOutputs(execution.outputs));
  assert.deepEqual(eventTypes(waiting), ['turn.started', 'item.started', 'request.opened', 'turn.state_changed']);
  const item = waiting.find((output) => output.kind === 'event' && output.event.type === 'item.started');
  const opened = waiting.find((output) => output.kind === 'event' && output.event.type === 'request.opened');
  assert.ok(item?.kind === 'event' && item.event.type === 'item.started');
  assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
  const request = opened.event.payload.request;
  assert.ok(request.requestKind === 'approval' && request.subject.kind !== 'plan');
  assert.equal(item.event.payload.itemId, request.subject.itemId);

  assert.deepEqual(await execution.resolveRequest({ resolution: {
    requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId('accept'),
  } }), { status: 'delivered' });
  const resumed = await Array.fromAsync(readProviderOutputs(execution.outputs));
  assert.deepEqual(eventTypes(resumed), ['content.delta', 'item.completed', 'usage.observed', 'turn.completed']);
  // Codex never completed the command, so it is not reported as completed when the turn ends.
  const closed = resumed.find((output) => output.kind === 'event' && output.event.type === 'item.completed');
  assert.ok(closed?.kind === 'event' && closed.event.type === 'item.completed');
  assert.deepEqual([closed.event.payload.itemId, closed.event.payload.status], [item.event.payload.itemId, 'failed']);
  assert.deepEqual(codex.sentMessages.filter((message) => !('method' in message)), [{ id: 'approval-1', result: { decision: 'accept' } }]);
  await session.close({ reason: 'other' });
});

test('Codex live adapter sends turn interrupts for active cancellations', async (t) => {
  const codex = liveProcess((message, process) => {
    const id = turnStartId(message);
    if (id !== undefined) {
      process.push({ id, result: { turn: { id: 'turn-live-1', status: 'inProgress' } } });
      process.push({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: 'turn-live-1' } } });
    } else if ('method' in message && message.method === 'turn/interrupt' && 'id' in message) {
      process.push({ id: message.id, result: { status: 'interrupted' } });
    }
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn(turnInput());
  const iterator = providerOutputIterator(execution.outputs);
  assert.equal((await iterator.next()).value?.kind, 'event');

  assert.equal(session.interruption.kind, 'supported');
  if (session.interruption.kind !== 'supported') return;
  const result = await session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested', requestedAt: ISO_NOW });
  await iterator.return?.();

  assert.equal(result.status, 'accepted');
  assert.deepEqual(
    codex.sentMessages.flatMap((message) => 'method' in message && message.method === 'turn/interrupt' ? [message.params] : []),
    [{ threadId: THREAD_ID, turnId: 'turn-live-1' }],
  );
});

test('Codex live adapter resumes the exact thread in a fresh process after a crash', async (t) => {
  const crashed = liveProcess((message, codex) => {
    const id = turnStartId(message);
    if (id === undefined) return;
    codex.push({ id, result: { turn: { id: 'turn-live-1', status: 'inProgress' } } });
    codex.push({ method: 'turn/started', params: { threadId: THREAD_ID, turn: { id: 'turn-live-1' } } });
    setImmediate(() => {
      codex.writeStderr('token=super-secret-token');
      codex.exit(1);
    });
  });
  const retry = completingTurn('turn-live-2');
  const harness = await createCodexTestInstance({ processes: [crashed, retry] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));

  await assert.rejects(
    Array.fromAsync(readProviderOutputs(session.startTurn(turnInput()).outputs)),
    transportFailure('codex_app_server_process_exited'),
  );
  const resumed = await resumeAfterFailure(harness, session);
  const retryEvents = await Array.fromAsync(readProviderOutputs(resumed.startTurn(turnInput(203)).outputs));

  assert.deepEqual(eventTypes(retryEvents), ['turn.started', 'usage.observed', 'turn.completed']);
  assert.equal(resumedExactThread(retry), true);
  await resumed.close({ reason: 'other' });
});

test('Codex live adapter resumes the exact thread after a protocol error', async (t) => {
  const invalid = liveProcess((message, codex) => {
    if (turnStartId(message) !== undefined) codex.writeStdout('not-json token=super-secret-token\n');
  });
  const retry = completingTurn('turn-live-2');
  const harness = await createCodexTestInstance({ processes: [invalid, retry] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));

  await assert.rejects(
    Array.fromAsync(readProviderOutputs(session.startTurn(turnInput()).outputs)),
    transportFailure('codex_app_server_invalid_stdout'),
  );
  assert.equal(invalid.killed(), true);
  const resumed = await resumeAfterFailure(harness, session);
  const retryEvents = await Array.fromAsync(readProviderOutputs(resumed.startTurn(turnInput(204)).outputs));

  assert.deepEqual(eventTypes(retryEvents), ['turn.started', 'usage.observed', 'turn.completed']);
  assert.equal(resumedExactThread(retry), true);
  await resumed.close({ reason: 'other' });
});
