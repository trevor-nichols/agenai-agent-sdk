// ------------------------------------------------------------------------------------------------
//                tokenUsageDescendants.test.ts - Subagent thread totals in the session usage series - Dependencies: tokenUsageTraffic
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  completed,
  counters,
  events,
  spawned,
  started,
  summarize,
  THREAD_ID,
  threadUsage,
  usage,
  usageEvents,
  usageSession,
} from './support/tokenUsageTraffic.js';

test('a thread the session never spawned is not counted', async (t) => {
  const { run } = await usageSession(t);
  const outputs = await run((turnId) => [
    started(turnId),
    threadUsage('unrelated-thread', 'unrelated-turn', { input: 1, cached: 0, output: 1, reasoning: 0 }),
    completed(turnId),
  ]);
  assert.deepEqual(events(outputs).map((event) => event.type), ['turn.started', 'usage.observed', 'turn.completed']);
  assert.deepEqual(usageEvents(outputs)[0]!.payload.measurement, { kind: 'unavailable', reasons: ['not_reported'] });
});

test('the session total adds the latest total of every descendant thread, and replays change nothing', async (t) => {
  const { run } = await usageSession(t);
  const outputs = await run((turnId) => [
    started(turnId),
    usage(turnId, { input: 100, cached: 40, output: 20, reasoning: 5 }, { input: 100, cached: 40, output: 20, reasoning: 5 }),
    spawned(THREAD_ID, turnId, 'child-thread'),
    threadUsage('child-thread', 'child-turn', { input: 5, cached: 0, output: 4, reasoning: 0 }),
    spawned('child-thread', 'child-turn', 'grandchild-thread'),
    threadUsage('grandchild-thread', 'grandchild-turn', { input: 7, cached: 2, output: 3, reasoning: 1 }),
    { method: 'thread/started', params: { thread: { id: 'reviewer-thread', parentThreadId: 'grandchild-thread' } } },
    threadUsage('reviewer-thread', 'reviewer-turn', { input: 2, cached: 0, output: 1, reasoning: 0 }),
    threadUsage('child-thread', 'child-turn', { input: 5, cached: 0, output: 4, reasoning: 0 }),
    threadUsage('child-thread', 'child-turn', { input: 9, cached: 1, output: 6, reasoning: 0 }),
    completed(turnId),
  ]);
  const observed = usageEvents(outputs);
  const inputs = observed.map((event) => event.payload.measurement.kind === 'snapshot'
    ? event.payload.measurement.counters.inputTokens : null);
  assert.deepEqual(inputs.map((count) => count && 'value' in count ? count.value : null), [100, 105, 112, 114, 118]);
  assert.deepEqual(summarize(observed).total.counters,
    counters({ input: 118, cached: 43, output: 30, reasoning: 6 }));
});

test("a descendant's total that arrives before its spawn is known counts once the spawn is observed", async (t) => {
  const { run } = await usageSession(t);
  const outputs = await run((turnId) => [
    started(turnId),
    threadUsage('child-thread', 'child-turn', { input: 5, cached: 0, output: 4, reasoning: 0 }),
    usage(turnId, { input: 100, cached: 40, output: 20, reasoning: 5 }, { input: 100, cached: 40, output: 20, reasoning: 5 }),
    spawned(THREAD_ID, turnId, 'child-thread'),
    completed(turnId),
  ]);
  assert.deepEqual(summarize(usageEvents(outputs)).total.counters,
    counters({ input: 105, cached: 40, output: 24, reasoning: 5 }));
});

test('a descendant total that decreases fails the turn with the usage contract code', async (t) => {
  const { run } = await usageSession(t);
  await assert.rejects(run((turnId) => [
    started(turnId),
    spawned(THREAD_ID, turnId, 'child-thread'),
    threadUsage('child-thread', 'child-turn', { input: 50, cached: 0, output: 4, reasoning: 0 }),
    threadUsage('child-thread', 'child-turn', { input: 40, cached: 0, output: 4, reasoning: 0 }),
    completed(turnId),
  ]), { code: 'usage_counter_regression' });
});
