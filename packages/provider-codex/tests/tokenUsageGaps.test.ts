// ------------------------------------------------------------------------------------------------
//                tokenUsageGaps.test.ts - Missing, replayed and historical Codex usage stays honest - Dependencies: tokenUsageTraffic
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  atLeast,
  completed,
  counters,
  events,
  started,
  summarize,
  unknownOrigin,
  usage,
  usageEvents,
  usageSession,
} from './support/tokenUsageTraffic.js';

for (const replay of [false, true]) test(`a successful turn with ${replay ? 'unchanged' : 'missing'} usage keeps a sticky gap`, async (t) => {
  const { run } = await usageSession(t);
  const first = await run((turnId) => [started(turnId),
    usage(turnId, { input: 100, cached: 40, output: 10, reasoning: 5 }, { input: 100, cached: 40, output: 10, reasoning: 5 }),
    completed(turnId)]);
  const missing = await run((turnId) => [started(turnId),
    ...(replay ? [usage(turnId, { input: 100, cached: 40, output: 10, reasoning: 5 },
      { input: 100, cached: 40, output: 10, reasoning: 5 })] : []), completed(turnId)]);
  assert.deepEqual(events(missing).map(event => event.type), ['turn.started', 'usage.observed', 'turn.completed']);
  assert.deepEqual(usageEvents(missing)[0]!.payload.measurement, { kind: 'unavailable', reasons: ['not_reported'] });
  const terminal = events(missing).at(-1);
  assert.equal(terminal?.type, 'turn.completed');
  assert.equal(terminal?.type === 'turn.completed' && terminal.payload.outcome, 'completed');
  const later = await run((turnId) => [started(turnId),
    usage(turnId, { input: 120, cached: 40, output: 14, reasoning: 5 }, { input: 20, cached: 0, output: 4, reasoning: 0 }),
    completed(turnId)]);
  assert.deepEqual(summarize([...usageEvents(first), ...usageEvents(missing), ...usageEvents(later)]).total.counters,
    counters({ input: 120, cached: 40, output: 14, reasoning: 5 }, atLeast('not_reported')));
});

test('a context-fill marker before any measurement never becomes zero consumption', async (t) => {
  const { run } = await usageSession(t);
  const outputs = await run((turnId) => [started(turnId),
    usage(turnId, { input: 0, cached: 0, output: 0, reasoning: 0 }, { input: 0, cached: 0, output: 0, reasoning: 0 },
      { totalTokens: 1_000 }), completed(turnId)]);
  assert.deepEqual(usageEvents(outputs).map(event => event.payload.measurement),
    [{ kind: 'unavailable', reasons: ['counter_discontinuity'] }]);
  const later = await run((turnId) => [started(turnId),
    usage(turnId, { input: 30, cached: 10, output: 5, reasoning: 1 }, { input: 30, cached: 10, output: 5, reasoning: 1 },
      { totalTokens: 1_035 }), completed(turnId)]);
  assert.deepEqual(summarize([...usageEvents(outputs), ...usageEvents(later)]).total.counters,
    counters({ input: 30, cached: 10, output: 5, reasoning: 1 }, atLeast('counter_discontinuity'),
      atLeast('not_reported', 'counter_discontinuity')));
});

for (const [status, reason] of [['completed', 'not_reported'], ['failed', 'native_result_incomplete'],
  ['interrupted', 'observation_interrupted']] as const) {
  test(`an initial ${status} turn without native usage reports unavailability`, async (t) => {
    const { run } = await usageSession(t);
    const outputs = await run(turnId => [started(turnId), completed(turnId, status)]);
    assert.deepEqual(events(outputs).map(event => event.type), ['turn.started', 'usage.observed', 'turn.completed']);
    assert.deepEqual(usageEvents(outputs)[0]!.payload.measurement, { kind: 'unavailable', reasons: [reason] });
  });
}

for (const beforeStart of [true, false]) {
  test(`historical usage ${beforeStart ? 'before' : 'after'} turn start does not cover the new execution`, async (t) => {
    const { run } = await usageSession(t, { resume: true });
    const historical = usage('historical-native-turn', { input: 500, cached: 200, output: 90, reasoning: 30 },
      { input: 50, cached: 0, output: 9, reasoning: 3 });
    const outputs = await run(turnId => [
      ...(beforeStart ? [historical, started(turnId)] : [started(turnId), historical]), completed(turnId),
    ]);
    assert.deepEqual(events(outputs).map(event => event.type),
      ['turn.started', 'usage.observed', 'context.usage.updated', 'usage.observed', 'turn.completed']);
    const observed = usageEvents(outputs);
    const baseline = observed[0]!.payload.measurement;
    assert.equal(baseline.kind, 'snapshot');
    assert.deepEqual(baseline.kind === 'snapshot' && baseline.origin, { kind: 'unknown', cause: 'initial' });
    assert.deepEqual(observed[1]!.payload.measurement, { kind: 'unavailable', reasons: ['not_reported'] });
    const summary = summarize(observed);
    assert.deepEqual(summary.total.counters,
      counters({ input: 500, cached: 200, output: 90, reasoning: 30 }, atLeast('not_reported')));
    assert.deepEqual(summary.newWork.counters,
      counters({ input: 0, cached: 0, output: 0, reasoning: 0 }, unknownOrigin, unknownOrigin));
  });
}
