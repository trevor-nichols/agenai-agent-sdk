// ------------------------------------------------------------------------------------------------
//                adapterTurns.test.ts - Codex turn streaming, interruption and cancellation through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';
import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { providerOutputIterator, readProviderOutputs } from './support/providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const ISO_NOW = '2026-07-05T17:20:00.000Z';
const now = () => new Date(ISO_NOW);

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

async function waitForSentMethod(codex: ScriptedCodexProcess, method: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!codex.sentMessages.some((message) => 'method' in message && message.method === method)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${method}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function sessionProcess(threadId: string, messages: readonly CodexAppServerInboundMessage[] = []) {
  return createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: threadId } } },
    ...messages,
  ]);
}

// ------------------------------------------------------------------------------------------------
//                Turns
// ------------------------------------------------------------------------------------------------

test('Codex streams neutral events and keeps native diagnostic material private', async (t) => {
  for (const displayPolicy of [undefined, createRedactingDisplayPolicy()]) {
    const codex = sessionProcess('thr_123', [
      { id: 'agenai-codex-5', result: { turn: { id: 'turn_456', status: 'inProgress' } } },
      { method: 'turn/started', params: { threadId: 'thr_123', turn: { id: 'turn_456' } } },
      { method: 'item/agentMessage/delta', params: { threadId: 'thr_123', turnId: 'turn_456', itemId: 'msg_1', delta: 'Hello' } },
      { method: 'model/rerouted', params: {
        threadId: 'thr_123', turnId: 'turn_456', fromModel: 'requested', toModel: 'fallback', reason: 'availability',
        token: 'secret-token',
      } },
      { method: 'turn/completed', params: { threadId: 'thr_123', turn: { id: 'turn_456', status: 'completed' } } },
    ]);
    const harness = await createCodexTestInstance({
      processes: [codex], options: { now, ...(displayPolicy === undefined ? {} : { displayPolicy }) },
    });
    t.after(() => harness.dispose());
    const session = await harness.adapter.createSession(codexSessionInput(harness));
    const outputs = await Array.fromAsync(readProviderOutputs(session.startTurn(turnInput()).outputs));

    assert.deepEqual(eventTypes(outputs),
      ['turn.started', 'content.delta', 'runtime.warning', 'usage.observed', 'turn.completed']);
    assert.equal(JSON.stringify(outputs).includes('secret-token'), false);
    await session.close({ reason: 'other' });
  }
});

test('Codex interruption waits for turn identity and maps interrupted completion', async (t) => {
  const codex = sessionProcess('thr_123');
  const harness = await createCodexTestInstance({ processes: [codex], options: { now } });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const iterator = providerOutputIterator(session.startTurn(turnInput()).outputs);
  const next = iterator.next();
  await waitForSentMethod(codex, 'turn/start');
  assert.equal(session.interruption.kind, 'supported');
  if (session.interruption.kind !== 'supported') return;
  const interruption = session.interruption.interruptTurn({
    turnId: turnInput().turnId, reason: 'user_requested', requestedAt: ISO_NOW,
  });
  codex.push({ id: 'agenai-codex-5', result: { turn: { id: 'turn_456', status: 'inProgress' } } });
  await waitForSentMethod(codex, 'turn/interrupt');
  codex.push({ id: 'agenai-codex-6', result: {} });
  assert.equal((await interruption).status, 'accepted');
  codex.push({ method: 'turn/started', params: { threadId: 'thr_123', turn: { id: 'turn_456' } } });
  codex.push({ method: 'turn/completed', params: { threadId: 'thr_123', turn: { id: 'turn_456', status: 'interrupted' } } });

  const outputs: AgentProviderOutput[] = [(await next).value!];
  for (let item = await iterator.next(); !item.done; item = await iterator.next()) outputs.push(item.value);
  const terminals = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
    ? [output.event.payload.outcome] : []);
  assert.deepEqual(terminals, ['canceled']);
  assert.equal(eventTypes(outputs).at(-1), 'turn.completed');
  await session.close({ reason: 'other' });
});

test('Codex cancellation fences a lazy reservation before the first reader pull', { timeout: 5000 }, async (t) => {
  const codex = sessionProcess('thr_123');
  const harness = await createCodexTestInstance({ processes: [codex], options: { now } });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn(turnInput());
  const iterator = providerOutputIterator(execution.outputs);
  const first = iterator.next();
  assert.equal(session.interruption.kind, 'supported');
  if (session.interruption.kind !== 'supported') throw new Error('Codex interruption is required.');
  assert.deepEqual(await session.interruption.interruptTurn({
    turnId: execution.turnId, reason: 'user_requested', requestedAt: ISO_NOW,
  }), { status: 'canceled' });
  await assert.rejects(first, ProviderTurnNotStartedError);
  assert.equal(codex.sentMessages.some((message) => 'method' in message && message.method === 'turn/start'), false);
  await session.close({ reason: 'other' });
});
