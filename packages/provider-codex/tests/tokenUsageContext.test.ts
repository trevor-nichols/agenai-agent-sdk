// ------------------------------------------------------------------------------------------------
//                tokenUsageContext.test.ts - Codex's context-window occupancy through the public driver - Dependencies: tokenUsageTraffic
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentTurnId,
  type AgentContextUsage,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { breakdown, completed, events, spawned, started, THREAD_ID, usageSession } from './support/tokenUsageTraffic.js';

// ------------------------------------------------------------------------------------------------
//                Native Traffic
// ------------------------------------------------------------------------------------------------

type Window = number | null | 'absent';
type NativeTurn = (nativeTurnId: string) => readonly CodexAppServerInboundMessage[];

/** One thread's reports: each request used `used` tokens, which its cumulative total accumulates. */
function reporter(threadId = THREAD_ID) {
  let cumulative = 0;
  return (turnId: string, used: number, window: Window = 1_000): CodexAppServerInboundMessage => {
    cumulative += used;
    return { method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: {
      total: breakdown({ input: cumulative, cached: 0, output: 0, reasoning: 0 }),
      last: breakdown({ input: used, cached: 0, output: 0, reasoning: 0 }),
      ...(window === 'absent' ? {} : { modelContextWindow: window }),
    } } };
  };
}

const compaction = (turnId: string, method: 'item/started' | 'item/completed', id: string): CodexAppServerInboundMessage =>
  ({ method, params: { threadId: THREAD_ID, turnId, item: { id, type: 'contextCompaction' } } });

/** A Codex that answers initialize, thread start and resume, and plays one native turn per `turn/start`. */
function codexProcess(turns: readonly NativeTurn[]) {
  let sequence = 0;
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message && 'id' in message)) return;
    if (message.method === 'initialize') codex.push({ id: message.id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else if (message.method === 'config/read') codex.push({ id: message.id, result: { config: {} } });
    else if (message.method === 'configRequirements/read') codex.push({ id: message.id, result: { requirements: null } });
    if (message.method === 'thread/start' || message.method === 'thread/resume') codex.push({ id: message.id, result: { thread: { id: THREAD_ID } } });
    if (message.method !== 'turn/start') return;
    sequence += 1;
    const nativeTurnId = `native-context-${sequence}`;
    codex.push({ id: message.id, result: { turn: { id: nativeTurnId } } });
    for (const native of turns[sequence - 1]?.(nativeTurnId) ?? []) codex.push(native);
  });
}

const types = (outputs: readonly AgentProviderOutput[]) => events(outputs).map((event) => event.type);
const occupancy = (outputs: readonly AgentProviderOutput[]): AgentContextUsage[] =>
  events(outputs).flatMap((event) => event.type === 'context.usage.updated' ? [event.payload] : []);
const at = (usedTokens: number, maxTokens = 1_000): AgentContextUsage => ({ measurementScope: 'session', usedTokens, maxTokens });

// ------------------------------------------------------------------------------------------------
//                Codex's Own Numbers
// ------------------------------------------------------------------------------------------------

test('occupancy is the latest request Codex reports against its own window, for the session', async (t) => {
  const { run, capabilities } = await usageSession(t);
  assert.deepEqual(capabilities.context.usage, { kind: 'supported', measurementScopes: ['session'] });
  const report = reporter();
  const outputs = await run((turnId) => [started(turnId), report(turnId, 42), report(turnId, 300, 128_000), completed(turnId)]);
  assert.deepEqual(types(outputs),
    ['turn.started', 'usage.observed', 'context.usage.updated', 'usage.observed', 'context.usage.updated', 'turn.completed']);
  assert.deepEqual(occupancy(outputs), [at(42), at(300, 128_000)]);
});

for (const [name, used, window] of [
  ['no window', 10, null],
  ['an absent window', 10, 'absent'],
  ['a zero window', 10, 0],
  ['a request beyond its window', 1_001, 1_000],
] as const satisfies readonly (readonly [string, number, Window])[]) {
  test(`a report with ${name} publishes its consumption and no occupancy`, async (t) => {
    const { run } = await usageSession(t);
    const outputs = await run((turnId) => [started(turnId), reporter()(turnId, used, window), completed(turnId)]);
    assert.deepEqual(types(outputs), ['turn.started', 'usage.observed', 'turn.completed']);
  });
}

test("a subagent thread's window is not the session's occupancy", async (t) => {
  const { run } = await usageSession(t);
  const outputs = await run((turnId) => [
    started(turnId), spawned(THREAD_ID, turnId, 'thread-child'), reporter('thread-child')(turnId, 500), completed(turnId),
  ]);
  assert.deepEqual(types(outputs).filter((type) => type.endsWith('usage.observed') || type.startsWith('context.')), ['usage.observed']);
});

// ------------------------------------------------------------------------------------------------
//                One Series Per Session
// ------------------------------------------------------------------------------------------------

test('occupancy never repeats or falls until a completed compaction is published, and the compacted value follows it', async (t) => {
  const { run } = await usageSession(t);
  const report = reporter();
  const first = await run((turnId) => [started(turnId), report(turnId, 600), report(turnId, 600), report(turnId, 500), completed(turnId)]);
  assert.deepEqual(occupancy(first), [at(600)]);

  const second = await run((turnId) => [
    started(turnId),
    compaction(turnId, 'item/started', 'compact-1'),
    report(turnId, 120),
    compaction(turnId, 'item/completed', 'compact-1'),
    report(turnId, 100),
    completed(turnId),
  ]);
  assert.deepEqual(types(second),
    ['turn.started', 'item.started', 'usage.observed', 'item.completed', 'context.usage.updated', 'usage.observed', 'turn.completed']);
  assert.deepEqual(occupancy(second), [at(120)]);

  const third = await run((turnId) => [
    started(turnId),
    compaction(turnId, 'item/started', 'compact-failed'),
    report(turnId, 90),
    compaction(turnId, 'item/started', 'compact-unknown'),
    report(turnId, 80),
    report(turnId, 700),
    completed(turnId),
  ]);
  assert.deepEqual(events(third).flatMap((event) => event.type === 'item.completed' ? [event.payload.status] : []), ['failed', 'failed']);
  assert.deepEqual(occupancy(third), [at(700)]);
});

test('the session keeps one series across the Codex process a configuration change starts', { timeout: 10_000 }, async (t) => {
  const report = reporter();
  const first = codexProcess([(turnId) => [started(turnId), report(turnId, 300), completed(turnId)]]);
  const replacement = codexProcess([(turnId) => [
    started(turnId), report(turnId, 300), report(turnId, 250), report(turnId, 400), completed(turnId),
  ]]);
  const harness = await createCodexTestInstance({ processes: [first, replacement] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const turn = (sequence: number) => Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId(`codex-context-turn-${sequence}`), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs));

  assert.deepEqual(occupancy(await turn(1)), [at(300)]);
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  await session.configuration.applyConfigurationSelection({ selection: {
    key: 'sandbox_mode', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'read-only' },
  } });
  // A sandbox mode travels only on an opening: the next turn, not the selection, starts the new process.
  assert.equal(first.killed(), false);
  const resumed = await turn(2);
  assert.equal(first.killed(), true);
  assert.ok(replacement.sentMessages.some((message) => 'method' in message && message.method === 'thread/resume'));
  assert.deepEqual(types(resumed),
    ['turn.started', 'usage.observed', 'usage.observed', 'usage.observed', 'context.usage.updated', 'turn.completed']);
  assert.deepEqual(occupancy(resumed), [at(400)]);
});

test('the compacted value follows the compaction a session operation completes', { timeout: 10_000 }, async (t) => {
  const { codex, run, session } = await usageSession(t);
  const report = reporter();
  assert.deepEqual(occupancy(await run((turnId) => [started(turnId), report(turnId, 600), completed(turnId)])), [at(600)]);
  const { operations } = session;
  assert.equal(operations.kind, 'supported');
  if (operations.kind !== 'supported') return;
  const outputs: AgentProviderOutput[] = [];
  const operation = operations.invokeOperation({
    invocation: {
      invocationId: parseAgentOperationInvocationId('codex-context-compaction'),
      operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID),
      expectedRevision: 1,
      values: [],
    },
    observationTurnId: parseAgentTurnId('codex-context-compaction'),
    onOutput: (output) => { outputs.push(output); },
  });
  const compactStart = () => codex.sentMessages.find((message) => 'method' in message && 'id' in message && message.method === 'thread/compact/start');
  await waitUntil(() => compactStart() !== undefined, 'Codex receives thread/compact/start');
  const request = compactStart();
  assert.ok(request && 'id' in request);
  codex.push({ id: request.id, result: {} });
  codex.push(started('compact-turn'));
  codex.push(compaction('compact-turn', 'item/started', 'compact-operation'));
  codex.push(report('compact-turn', 120));
  codex.push(compaction('compact-turn', 'item/completed', 'compact-operation'));
  codex.push(completed('compact-turn'));

  assert.deepEqual(await settleWithin(operation, 'the compaction completes'), { invocationId: 'codex-context-compaction', status: 'completed' });
  assert.deepEqual(types(outputs), ['item.started', 'usage.observed', 'item.completed', 'context.usage.updated']);
  assert.deepEqual(occupancy(outputs), [at(120)]);
});
