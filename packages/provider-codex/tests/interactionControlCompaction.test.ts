// ------------------------------------------------------------------------------------------------
//                interactionControlCompaction.test.ts - Codex compact-context operation through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderConversationId,
  parseAgentTurnId,
  type AgentOperationInvocation,
} from '@agen-ai/agent-protocol';
import type { AgentProviderInvokeOperationInput, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexAppServerRequest } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { collectedWithin, waitUntil } from './support/providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

function invocation(sequence: number): AgentOperationInvocation {
  return {
    invocationId: parseAgentOperationInvocationId(`codex-compaction-invocation-${sequence}`),
    operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID),
    expectedRevision: 1,
    values: [],
  };
}

const observationTurnId = (sequence: number) => parseAgentTurnId(`codex-compaction-invocation-${sequence}`);

/** An idle session resumed on `thread-1`, whose earlier usage Codex never reported to it. */
async function compactionSession(t: TestContext) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-1' } } },
  ]);
  const harness = await createCodexTestInstance({
    processes: [codex], options: { now: () => new Date('2026-09-01T12:00:00.000Z') },
  });
  t.after(() => harness.dispose());
  const { resumption } = harness.adapter;
  assert.equal(resumption.kind, 'supported');
  if (resumption.kind !== 'supported') throw new Error('Codex sessions must resume.');
  const session = await resumption.resumeSession({
    ...codexSessionInput(harness, { sessionId: 'codex-compaction-session' }),
    binding: { conversationId: parseAgentProviderConversationId('thread-1') },
  });
  const { operations } = session;
  assert.equal(operations.kind, 'supported');
  if (operations.kind !== 'supported') throw new Error('Codex operations are required.');
  const invoke = async (sequence: number, input: Omit<AgentProviderInvokeOperationInput, 'invocation' | 'observationTurnId'> = {}) =>
    operations.invokeOperation({ invocation: invocation(sequence), observationTurnId: observationTurnId(sequence), ...input });
  return { codex, invoke };
}

async function sentRequest(codex: ScriptedCodexProcess, method: string): Promise<CodexAppServerRequest> {
  const find = () => codex.sentMessages.find((message): message is CodexAppServerRequest =>
    'method' in message && 'id' in message && message.method === method);
  await waitUntil(() => find() !== undefined, `Codex to receive ${method}`);
  return find()!;
}

const sentCount = (codex: ScriptedCodexProcess, method: string) =>
  codex.sentMessages.filter((message) => 'method' in message && message.method === method).length;

const outputTypes = (outputs: readonly AgentProviderOutput[]) =>
  outputs.map((output) => output.kind === 'event' ? output.event.type : output.kind);

const compactionItem = (method: 'item/started' | 'item/completed', id = 'compact-item-1') =>
  ({ method, params: { threadId: 'thread-1', turnId: 'compact-turn-1', item: { id, type: 'contextCompaction' } } });

function compactionLifecycle(codex: ScriptedCodexProcess): void {
  codex.push({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'compact-turn-1' } } });
  codex.push(compactionItem('item/started'));
  codex.push({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', turnId: 'compact-turn-1', tokenUsage: {
    total: { totalTokens: 1_024, inputTokens: 1_000, cachedInputTokens: 400, outputTokens: 24, reasoningOutputTokens: 8 },
    last: { totalTokens: 124, inputTokens: 100, cachedInputTokens: 0, outputTokens: 24, reasoningOutputTokens: 8 },
    modelContextWindow: 128_000,
  } } });
  codex.push(compactionItem('item/completed'));
  codex.push({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'compact-turn-1', status: 'completed' } } });
}

// ------------------------------------------------------------------------------------------------
//                Exact Lifecycle
// ------------------------------------------------------------------------------------------------

test('Codex compact-context operation consumes the exact terminal lifecycle', async (t) => {
  const { codex, invoke } = await compactionSession(t);
  let started = 0;
  const outputs: AgentProviderOutput[] = [];
  const operation = invoke(1, {
    onOutput: (output) => { outputs.push(output); },
    onProviderExecutionStarted: () => {
      assert.equal(sentCount(codex, 'thread/compact/start'), 0);
      started += 1;
    },
  });
  const request = await sentRequest(codex, 'thread/compact/start');
  codex.push({ id: request.id, result: {} });
  compactionLifecycle(codex);
  assert.deepEqual(await operation, { invocationId: 'codex-compaction-invocation-1', status: 'completed' });
  assert.equal(started, 1);
  assert.deepEqual(outputTypes(outputs), ['item.started', 'usage.observed', 'context.usage.updated', 'item.completed']);
  const occupancy = outputs[2];
  assert.ok(occupancy?.kind === 'event' && occupancy.event.type === 'context.usage.updated');
  assert.deepEqual(occupancy.event.payload, { measurementScope: 'session', usedTokens: 124, maxTokens: 128_000 });
  const usage = outputs[1];
  assert.ok(usage?.kind === 'event' && usage.event.type === 'usage.observed');
  assert.equal(usage.event.turnId, observationTurnId(1));
  assert.ok(usage.event.payload.measurement.kind === 'snapshot');
  assert.deepEqual(usage.event.payload.measurement.origin, { kind: 'unknown', cause: 'initial' });
  assert.deepEqual(usage.event.payload.measurement.counters.inputTokens, { kind: 'exact', value: 1_000 });
  assert.deepEqual(usage.event.payload.measurement.counters.cacheReadInputTokens,
    { kind: 'at_least', value: 400, reasons: ['not_reported'] });
  const compaction = outputs.at(-1);
  assert.ok(compaction?.kind === 'event' && compaction.event.type === 'item.completed');
  assert.equal(compaction.event.turnId, observationTurnId(1));
  assert.equal(compaction.event.payload.itemKind, 'context_compaction');
  assert.ok('details' in compaction.event.payload && compaction.event.payload.details);
  assert.equal(compaction.event.payload.details.trigger, 'manual');
});

test('Codex compaction publishes interrupted usage before a transport failure', async (t) => {
  const { codex, invoke } = await compactionSession(t);
  const outputs: AgentProviderOutput[] = [];
  const totals = { totalTokens: 120, inputTokens: 100, cachedInputTokens: 40, outputTokens: 20, reasoningOutputTokens: 5 };
  const operation = invoke(1, {
    onOutput(output) {
      outputs.push(output);
      if (outputs.length === 1) codex.exit(0);
    },
  });
  const compact = await sentRequest(codex, 'thread/compact/start');
  codex.push({ id: compact.id, result: {} });
  codex.push({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'compact-turn-1' } } });
  codex.push({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-1', turnId: 'compact-turn-1',
    tokenUsage: { total: totals, last: totals, modelContextWindow: 1_000 } } });
  await assert.rejects(operation, /closed|aborted/u);
  assert.deepEqual(outputTypes(outputs), ['usage.observed', 'context.usage.updated', 'usage.observed']);
  const interrupted = outputs.at(-1);
  assert.ok(interrupted?.kind === 'event' && interrupted.event.type === 'usage.observed');
  assert.ok(interrupted.event.payload.measurement.kind === 'snapshot');
  assert.deepEqual(interrupted.event.payload.measurement.counters.inputTokens,
    { kind: 'at_least', value: 100, reasons: ['observation_interrupted'] });
  assert.equal(sentCount(codex, 'thread/compact/start'), 1);
});

// ------------------------------------------------------------------------------------------------
//                Pre-Send Failures And Protocol Drift
// ------------------------------------------------------------------------------------------------

test('Codex compact-context preserves pre-send failures as not started', async (t) => {
  await t.test('closed client', async (child) => {
    const { codex, invoke } = await compactionSession(child);
    codex.exit(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    let started = 0;
    await assert.rejects(invoke(6, { onProviderExecutionStarted: () => { started += 1; } }), /closed|exited/u);
    assert.equal(started, 0);
    assert.equal(sentCount(codex, 'thread/compact/start'), 0);
  });


});

test('compaction preserves its native terminal after the start and output observers fail', async (t) => {
  const { codex, invoke } = await compactionSession(t);
  let outputCalls = 0;
  const operation = invoke(7, {
    onProviderExecutionStarted() { throw new Error('application observer failed'); },
    onOutput() {
      if (++outputCalls === 1) return Promise.reject(new Error('application output observer failed'));
    },
  });
  const request = await sentRequest(codex, 'thread/compact/start');
  codex.push({ id: request.id, result: {} });
  compactionLifecycle(codex);
  assert.deepEqual(await operation, { invocationId: 'codex-compaction-invocation-7', status: 'completed' });
  assert.equal(outputCalls, 4);
});

test('Codex compact-context operation rejects malformed receipts and protocol drift', async (t) => {
  await t.test('malformed response', async (child) => {
    const { codex, invoke } = await compactionSession(child);
    const operation = invoke(2);
    const request = await sentRequest(codex, 'thread/compact/start');
    codex.push({ id: request.id, result: ['accepted'] });
    await assert.rejects(operation, /invalid response/u);
  });

  await t.test('a second compaction item in the same turn', async (child) => {
    const { codex, invoke } = await compactionSession(child);
    const operation = invoke(3);
    const request = await sentRequest(codex, 'thread/compact/start');
    codex.push({ id: request.id, result: {} });
    for (const itemId of ['compact-item-1', 'compact-item-2']) codex.push(compactionItem('item/started', itemId));
    await assert.rejects(operation, /invalid item lifecycle/u);
  });
});

test("a compaction canceled once Codex has thread/compact/start gets Codex's interrupt as soon as turn/started names its turn", async (t) => {
  for (const moment of ['before Codex replies', 'after Codex replies']) {
    await t.test(moment, async (child) => {
      const { codex, invoke } = await compactionSession(child);
      const controller = new AbortController();
      const operation = invoke(5, { signal: controller.signal }).then((result) => ({ result }), (error: unknown) => ({ error: String(error) }));
      const compactRequest = await sentRequest(codex, 'thread/compact/start');
      if (moment === 'after Codex replies') {
        codex.push({ id: compactRequest.id, result: {} });
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      controller.abort('user_canceled');
      if (moment === 'before Codex replies') codex.push({ id: compactRequest.id, result: {} });
      codex.push({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'compact-turn-1' } } });
      const interrupts = await collectedWithin(() => codex.sentMessages.filter((message) => 'method' in message && message.method === 'turn/interrupt'));
      assert.deepEqual(interrupts, [{ id: 'agenai-codex-6', method: 'turn/interrupt', params: { threadId: 'thread-1', turnId: 'compact-turn-1' } }]);
      codex.push({ id: 'agenai-codex-6', result: {} });
      codex.push({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'compact-turn-1', status: 'interrupted' } } });
      assert.deepEqual(await operation, { result: { invocationId: 'codex-compaction-invocation-5', status: 'accepted' } });
    });
  }
});

test('Codex compact-context cancellation interrupts and drains the provider turn', async (t) => {
  const { codex, invoke } = await compactionSession(t);
  const controller = new AbortController();
  const operation = invoke(4, { signal: controller.signal });
  const compactRequest = await sentRequest(codex, 'thread/compact/start');
  codex.push({ id: compactRequest.id, result: {} });
  codex.push({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'compact-turn-1' } } });
  await new Promise<void>((resolve) => setImmediate(resolve));
  controller.abort('user_canceled');
  const interruptRequest = await sentRequest(codex, 'turn/interrupt');
  assert.deepEqual(interruptRequest.params, { threadId: 'thread-1', turnId: 'compact-turn-1' });
  codex.push({ id: interruptRequest.id, result: {} });
  codex.push(compactionItem('item/started'));
  codex.push(compactionItem('item/completed'));
  codex.push({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: 'compact-turn-1', status: 'interrupted' } } });
  assert.deepEqual(await operation, { invocationId: 'codex-compaction-invocation-4', status: 'accepted' });
});
