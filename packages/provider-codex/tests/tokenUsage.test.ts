// ------------------------------------------------------------------------------------------------
//                tokenUsage.test.ts - Codex thread totals through the public driver into a usage ledger - Dependencies: tokenUsageTraffic
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { approvedSession, submit } from './support/verifiedSession.js';
import {
  atLeast,
  breakdown,
  capturedUsage,
  completed,
  counters,
  events,
  started,
  summarize,
  THREAD_ID,
  threadUsage,
  unknownOrigin,
  usage,
  usageEvents,
  usageSession,
} from './support/tokenUsageTraffic.js';

test('a started thread reports its cumulative total once per change, never its last sample or a progress row', async (t) => {
  const { run } = await usageSession(t);
  const first = await run((turnId) => [
    started(turnId),
    capturedUsage(),
    usage(turnId, { input: 250, cached: 90, output: 50, reasoning: 12 }, { input: 120, cached: 50, output: 25, reasoning: 7 }),
    usage(turnId, { input: 250, cached: 90, output: 50, reasoning: 12 }, { input: 120, cached: 50, output: 25, reasoning: 7 }),
    completed(turnId),
  ]);
  assert.deepEqual(events(first).map((event) => event.type),
    ['turn.started', 'usage.observed', 'context.usage.updated', 'usage.observed', 'context.usage.updated', 'turn.completed']);
  const second = await run((turnId) => [
    started(turnId),
    usage(turnId, { input: 400, cached: 150, output: 80, reasoning: 20 }, { input: 150, cached: 60, output: 30, reasoning: 8 }),
    completed(turnId),
  ]);
  const observed = [...usageEvents(first), ...usageEvents(second)];
  assert.deepEqual(observed.map((event) => event.turnId), ['usage-turn-1', 'usage-turn-1', 'usage-turn-2']);
  assert.equal(new Set(observed.map((event) => event.payload.scope.scopeId)).size, 1);
  assert.deepEqual(observed.map((event) => event.payload.measurement.kind === 'snapshot' ? event.payload.measurement.origin : null),
    Array(3).fill({ kind: 'fresh_zero', cause: 'initial' }));
  assert.deepEqual(observed[0]!.payload.measurement.kind === 'snapshot' && observed[0]!.payload.measurement.counters,
    counters({ input: 30, cached: 0, output: 12, reasoning: 0 }));
  const summary = summarize(observed);
  assert.deepEqual(summary.total.counters, counters({ input: 400, cached: 150, output: 80, reasoning: 20 }));
  assert.deepEqual(summary.newWork.counters, counters({ input: 400, cached: 150, output: 80, reasoning: 20 }));
  assert.deepEqual(summary.total.attribution, { kind: 'unknown' });
  assert.equal(events([...first, ...second]).some((event) => event.type === 'progress.updated'), false);
});

test('a context-window fill opens a fresh epoch whose later totals add as discontinuous lower bounds', async (t) => {
  const { run } = await usageSession(t);
  const outputs = await run((turnId) => [
    started(turnId),
    usage(turnId, { input: 250, cached: 90, output: 50, reasoning: 12 }, { input: 250, cached: 90, output: 50, reasoning: 12 }),
    usage(turnId, { input: 0, cached: 0, output: 0, reasoning: 0 }, { input: 250, cached: 90, output: 50, reasoning: 12 },
      { totalTokens: 1_000 }),
    usage(turnId, { input: 30, cached: 10, output: 5, reasoning: 1 }, { input: 30, cached: 10, output: 5, reasoning: 1 },
      { totalTokens: 1_035 }),
    completed(turnId),
  ]);
  const observed = usageEvents(outputs);
  assert.deepEqual(observed.map((event) => event.payload.measurement.kind === 'snapshot'
    ? [event.payload.measurement.epoch, event.payload.measurement.origin.cause] : null),
  [[0, 'initial'], null, [1, 'native_reset']]);
  const summary = summarize(observed);
  assert.deepEqual(summary.total.counters, counters({ input: 280, cached: 100, output: 55, reasoning: 13 }, atLeast('counter_discontinuity'), atLeast('not_reported', 'counter_discontinuity')));
});

test('an interrupted turn makes the current and every later thread total a lower bound', async (t) => {
  const { run } = await usageSession(t);
  const interrupted = await run((turnId) => [
    started(turnId),
    usage(turnId, { input: 100, cached: 40, output: 20, reasoning: 5 }, { input: 100, cached: 40, output: 20, reasoning: 5 }),
    completed(turnId, 'interrupted'),
  ]);
  assert.deepEqual(events(interrupted).map((event) => event.type),
    ['turn.started', 'usage.observed', 'context.usage.updated', 'usage.observed', 'turn.completed']);
  const later = await run((turnId) => [
    started(turnId),
    usage(turnId, { input: 160, cached: 60, output: 30, reasoning: 6 }, { input: 60, cached: 20, output: 10, reasoning: 1 }),
    completed(turnId),
  ]);
  const observed = [...usageEvents(interrupted), ...usageEvents(later)];
  assert.deepEqual(observed.map((event) => event.payload.measurement.kind === 'snapshot' && event.payload.measurement.coverage),
    [{ kind: 'complete' }, { kind: 'partial', reasons: ['observation_interrupted'] }, { kind: 'partial', reasons: ['observation_interrupted'] }]);
  const summary = summarize(observed);
  assert.deepEqual(summary.total.counters, counters({ input: 160, cached: 60, output: 30, reasoning: 6 }, atLeast('observation_interrupted'), atLeast('not_reported', 'observation_interrupted')));
});

test('a resumed thread keeps restored totals and its historical replay but claims no new work', async (t) => {
  const { run } = await usageSession(t, { resume: true });
  const outputs = await run((turnId) => [
    started(turnId),
    usage('historical-native-turn', { input: 500, cached: 200, output: 90, reasoning: 30 }, { input: 50, cached: 0, output: 9, reasoning: 3 }),
    usage(turnId, { input: 620, cached: 260, output: 110, reasoning: 34 }, { input: 120, cached: 60, output: 20, reasoning: 4 }),
    completed(turnId),
  ]);
  const observed = usageEvents(outputs);
  assert.deepEqual(observed.map((event) => event.payload.measurement.kind === 'snapshot' ? event.payload.measurement.origin : null),
    Array(2).fill({ kind: 'unknown', cause: 'initial' }));
  const summary = summarize(observed);
  assert.deepEqual(summary.total.counters, counters({ input: 620, cached: 260, output: 110, reasoning: 34 }));
  assert.deepEqual(summary.newWork.counters, counters({ input: 0, cached: 0, output: 0, reasoning: 0 }, unknownOrigin, unknownOrigin));
});

for (const reported of [false, true]) {
  test(`transport loss ${reported ? 'after' : 'before'} a usage report publishes interrupted coverage before rejecting the original reader`, async (t) => {
    const { start, codex } = await usageSession(t);
    const execution = start((turnId) => [started(turnId), ...(reported
      ? [usage(turnId, { input: 100, cached: 40, output: 20, reasoning: 5 }, { input: 100, cached: 40, output: 20, reasoning: 5 })]
      : [])]);
    const outputs: AgentProviderOutput[] = [];
    await assert.rejects(async () => {
      for await (const output of execution.outputs) {
        outputs.push(output);
        if (events(outputs).length === (reported ? 2 : 1)) codex.exit(1);
      }
    }, { reasonCode: 'codex_app_server_process_exited' });
    assert.deepEqual(events(outputs).map((event) => event.type),
      reported ? ['turn.started', 'usage.observed', 'context.usage.updated', 'usage.observed'] : ['turn.started', 'usage.observed']);
    if (reported) {
      assert.deepEqual(summarize(usageEvents(outputs)).total.counters,
        counters({ input: 100, cached: 40, output: 20, reasoning: 5 }, atLeast('observation_interrupted'), atLeast('not_reported', 'observation_interrupted')));
    } else {
      assert.deepEqual(usageEvents(outputs)[0]!.payload.measurement,
        { kind: 'unavailable', reasons: ['observation_interrupted'] });
    }
  });
}

test('decreasing and malformed totals fail the turn with the usage contract code', async (t) => {
  const regression = await usageSession(t);
  await assert.rejects(regression.run((turnId) => [
    started(turnId),
    usage(turnId, { input: 100, cached: 40, output: 20, reasoning: 5 }, { input: 100, cached: 40, output: 20, reasoning: 5 }),
    usage(turnId, { input: 90, cached: 40, output: 25, reasoning: 5 }, { input: 10, cached: 0, output: 5, reasoning: 0 }),
    completed(turnId),
  ]), { code: 'usage_counter_regression' });
  const malformed = await usageSession(t);
  await assert.rejects(malformed.run((turnId) => [
    started(turnId),
    { method: 'thread/tokenUsage/updated', params: { threadId: THREAD_ID, turnId, tokenUsage: {
      total: breakdown({ input: 10, cached: 20, output: 1, reasoning: 0 }), last: breakdown({ input: 10, cached: 0, output: 1, reasoning: 0 }),
    } } },
    completed(turnId),
  ]), { code: 'usage_invalid' });
});

test('verified compaction consumes queued thread totals in order without replaying them on the next turn', async (t) => {
  const totals = (input: number) => ({ input, output: 1, cached: 0, reasoning: 0 });
  const run = await approvedSession(t, { reads: {
    'thread/read': ({ params }) => ({ result: { thread: {
      id: params.threadId!, cwd: run.workingDirectory, modelProvider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'low',
      status: { type: 'idle' },
    } } }),
    'thread/compact/start': () => {
      run.process().push(threadUsage(threadId, 'turn-compact-1', totals(20)));
      run.process().push(threadUsage('child', 'helper', totals(4)));
      return undefined;
    },
  } });
  const { operations, binding: { conversationId: threadId } } = run.session;
  assert.equal(operations.kind, 'supported');
  await submit(run.session);
  run.process().push(threadUsage(threadId, 'native-1', totals(10)));
  run.process().push({ method: 'thread/started', params: { thread: { id: 'child', parentThreadId: threadId } } });
  run.process().push(threadUsage('child', 'helper', totals(3)));
  const outputs: AgentProviderOutput[] = [];
  const result = await operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId('compact-context'),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('compact'),
    onOutput: (output) => { outputs.push(output); },
  });
  assert.equal(result.status, 'completed');
  const next = await submit(run.session, { turnId: parseAgentTurnId('next') });
  const inputs = (events: AgentProviderOutput[]) => usageEvents(events).flatMap(({ payload: { measurement } }) => {
    if (measurement.kind !== 'snapshot') return [];
    const count = measurement.counters.inputTokens;
    return 'value' in count ? [count.value] : [];
  });
  assert.deepEqual(inputs(outputs), [10, 13, 23, 24]);
  assert.deepEqual(inputs(next), []);
});
