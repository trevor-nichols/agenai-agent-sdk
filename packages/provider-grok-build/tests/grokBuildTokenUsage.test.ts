// ------------------------------------------------------------------------------------------------
//                grokBuildTokenUsage.test.ts - Grok native usage and context accounting through the runtime
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseAgentOperationId, parseAgentOperationInvocationId, parseAgentSessionId, parseAgentTurnId,
  type AgentEvent, type AgentUsageObservedEvent,
} from '@agen-ai/agent-protocol';
import { AgentProviderContractError, type AgentProviderSession } from '@agen-ai/agent-runtime';
import { admitTokenUsageEvent, createTokenUsageLedger, summarizeTokenUsageView } from '@agen-ai/agent-runtime/usage';
import { readGrokBuildFixture, type GrokBuildJson, type GrokBuildPeerTurn, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildTokenUsage } from '../src/node/usage.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

// The recorded parent's totals include all seven calls, two of which belong to its subagent.
const RECORDING = readGrokBuildFixture<{ turn: readonly GrokBuildRecordedStep[] }>('v1.0.77/native-turn.json').turn;
const completions = RECORDING.flatMap((step) => {
  if (!('notify' in step) || step.notify.method !== '_x.ai/session_notification') return [];
  const frame = step.notify.params as { sessionId: string; update: Record<string, GrokBuildJson> };
  return frame.update.sessionUpdate === 'turn_completed' ? [frame] : [];
});
const PARENT = completions.find(({ sessionId }) => sessionId === '01a1ec1b-e73d-75a3-b454-65a548408b40')!.update;
const CHILD = completions.find(({ sessionId }) => sessionId !== '01a1ec1b-e73d-75a3-b454-65a548408b40')!;

function report(turn: GrokBuildPeerTurn, update: Record<string, GrokBuildJson>, sessionId = GROK_BUILD_TEST_THREAD_ID) {
  turn.notify('_x.ai/session_notification', { sessionId, update });
}

function complete(turn: GrokBuildPeerTurn, usage?: Record<string, GrokBuildJson>, promptId = turn.promptId) {
  report(turn, { sessionUpdate: 'turn_completed', prompt_id: promptId, stop_reason: 'end_turn',
    ...(usage === undefined ? {} : { usage }) });
}

function stop(turn: GrokBuildPeerTurn, stopReason = 'end_turn') {
  return { stopReason, _meta: { promptId: turn.promptId } };
}

function totals(inputTokens: number, outputTokens: number, model = 'grok-4.7') {
  return { inputTokens, outputTokens, modelCalls: 1, modelUsage: { [model]: {} } };
}

function atLeast(value: number, ...reasons: string[]) {
  return { kind: 'at_least', value, reasons: reasons.length ? reasons : ['coverage_unknown'] };
}

async function run(session: AgentProviderSession, id: string) {
  const execution = session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId(id) });
  return (await Array.fromAsync(execution.outputs)).flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

const usageOf = (events: readonly AgentEvent[]) =>
  events.filter((event): event is AgentUsageObservedEvent => event.type === 'usage.observed');

function snapshot(observation: AgentUsageObservedEvent | undefined) {
  assert.ok(observation?.payload.measurement.kind === 'snapshot');
  return observation.payload.measurement;
}

const hasUncertainUsageCause = (code: string) => (error: unknown) =>
  error instanceof Error && error.name === 'ProviderTurnUncertaintyError'
    && error.cause instanceof AgentProviderContractError && error.cause.code === code;

test('a recorded parent prompt is one lower-bound snapshot that already includes its subagent', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      report(turn, CHILD.update, CHILD.sessionId);
      report(turn, { ...PARENT, prompt_id: turn.promptId });
      return stop(turn);
    },
  } });
  t.after(harness.cleanup);
  const events = await run(await harness.openSession(), 'recorded-parent-usage');
  const observations = usageOf(events);
  assert.equal(observations.length, 1);
  assert.deepEqual(observations[0]?.payload.view.population, { descendants: 'included', auxiliary: 'unknown' });
  const measured = snapshot(observations[0]);
  assert.deepEqual(measured.attribution, { kind: 'model', model: { modelId: 'grok-4.7-build' } });
  assert.deepEqual(measured.counters, {
    inputTokens: atLeast(122_499),
    cacheReadInputTokens: atLeast(85_760, 'not_reported', 'coverage_unknown'),
    cacheCreationInputTokens: { kind: 'unavailable', reasons: ['not_reported'] },
    cacheCreationFiveMinuteInputTokens: { kind: 'unavailable', reasons: ['unsupported'] },
    cacheCreationOneHourInputTokens: { kind: 'unavailable', reasons: ['unsupported'] },
    outputTokens: atLeast(662),
    reasoningOutputTokens: atLeast(470, 'not_reported', 'coverage_unknown'),
    modelCalls: atLeast(7),
    turns: { kind: 'unavailable', reasons: ['unsupported'] },
  });
});

test('prompts accumulate in one materialization; a repeated report and a prompt Grok started itself count once', async (t) => {
  let nativePrompts = 0;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      nativePrompts += 1;
      const own = { ...PARENT, prompt_id: turn.promptId };
      if (nativePrompts === 2) {
        const wake = { ...PARENT, prompt_id: 'grok-background-wake' };
        report(turn, wake);
        report(turn, wake);
      }
      report(turn, own);
      report(turn, own);
      return stop(turn);
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.openSession();
  const observations = usageOf([
    ...await run(session, 'first-usage'),
    ...await run(session, 'second-usage'),
  ]);
  assert.deepEqual(observations.map((event) => snapshot(event).counters.modelCalls), [atLeast(7), atLeast(14), atLeast(21)]);
  assert.equal(harness.peer.launches.length, 1);
  let ledger = createTokenUsageLedger({ sessionId: observations[0]!.sessionId });
  for (const observation of observations) {
    const admission = admitTokenUsageEvent(ledger, observation);
    assert.equal(admission.status, 'recorded');
    ledger = admission.ledger;
  }
  const summary = summarizeTokenUsageView(ledger, observations[0]!.payload.view.viewId);
  assert.equal(summary?.scopeCount, 1);
});

test('missing usage is not zero, malformed counters stay lower bounds, and mixed models leave attribution unknown', async (t) => {
  let promptCount = 0;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      promptCount += 1;
      if (promptCount === 1) complete(turn, { inputTokens: 8, outputTokens: -5, modelUsage: 'malformed' });
      if (promptCount === 2) complete(turn);
      if (promptCount === 3) complete(turn, totals(10, 1));
      if (promptCount === 4) complete(turn, totals(20, 3, 'grok-4.6'));
      return stop(turn);
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.openSession();
  const malformed = snapshot(usageOf(await run(session, 'malformed-native-counters'))[0]);
  assert.deepEqual(malformed.counters.inputTokens, atLeast(8));
  assert.deepEqual(malformed.counters.outputTokens, { kind: 'unavailable', reasons: ['not_reported'] });
  assert.deepEqual(malformed.attribution, { kind: 'unknown' });

  const missing = usageOf(await run(session, 'missing-native-counters'));
  assert.deepEqual(missing.map(({ payload }) => payload.measurement), [{ kind: 'unavailable', reasons: ['not_reported'] }]);
  const firstModel = snapshot(usageOf(await run(session, 'single-native-model'))[0]);
  assert.deepEqual(firstModel.attribution, { kind: 'model', model: { modelId: 'grok-4.7' } });
  const mixed = snapshot(usageOf(await run(session, 'mixed-native-models'))[0]);
  assert.deepEqual(mixed.attribution, { kind: 'unknown' });
  assert.deepEqual(mixed.counters.inputTokens, atLeast(38, 'not_reported', 'coverage_unknown'));
});

test("context occupancy uses the latest response and the context window Grok lists for the session's model", async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      report(turn, { sessionUpdate: 'response_completed', prompt_id: turn.promptId, usage: {
        input_tokens: 4_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 15,
      } });
      report(turn, { sessionUpdate: 'response_completed', prompt_id: turn.promptId, usage: {
        input_tokens: 9_000, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 0, output_tokens: 120, reasoning_tokens: 40,
      } });
      report(turn, { ...PARENT, prompt_id: turn.promptId });
      return stop(turn);
    },
  } });
  t.after(harness.cleanup);
  const events = await run(await harness.openSession(), 'latest-occupancy');
  assert.deepEqual(events.flatMap((event) => event.type === 'context.usage.updated' ? [event.payload] : []),
    [{ measurementScope: 'materialization', usedTokens: 11_120, maxTokens: 256_000 }]);
  assert.deepEqual(snapshot(usageOf(events)[0]).counters.inputTokens, atLeast(122_499));
});

test('a turn Grok reports no usage for closes with one checkpoint before its terminal event', async (t) => {
  let nativePrompts = 0;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) { return stop(turn, ++nativePrompts === 1 ? 'end_turn' : 'cancelled'); },
  } });
  t.after(harness.cleanup);
  const session = await harness.openSession();
  for (const [id, reason, outcome] of [
    ['complete-no-usage', 'not_reported', 'completed'],
    ['cancel-no-usage', 'observation_interrupted', 'canceled'],
  ] as const) {
    const relevant = (await run(session, id)).flatMap<unknown>((event) => event.type === 'usage.observed' ? [event.payload.measurement]
      : event.type === 'turn.completed' ? [event.payload.outcome] : []);
    assert.deepEqual(relevant, [{ kind: 'unavailable', reasons: [reason] }, outcome]);
  }
});

test('compaction adds once, gaps remain inexact, and a new materialization never imports previous totals', async (t) => {
  let nativePrompts = 0;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      nativePrompts += 1;
      if (nativePrompts === 1) complete(turn, totals(1_300, 31));
      if (nativePrompts === 2) {
        complete(turn, totals(100_000, 1_000));
        complete(turn, totals(100_000, 1_000));
      }
      if (nativePrompts > 3) complete(turn, totals(2_600, 62));
      return stop(turn);
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const initial = usageOf(await run(session, 'before-compaction'));
  assert.deepEqual(snapshot(initial[0]).counters.inputTokens, atLeast(1_300));
  assert.ok(session.operations.kind === 'supported');
  const compaction: AgentEvent[] = [];
  assert.equal((await session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('test-compact'), operationId: parseAgentOperationId('compact-context'),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('compact-observation'),
    onOutput(output) { if (output.kind === 'event') compaction.push(output.event); },
  })).status, 'completed');
  assert.deepEqual(usageOf(compaction).map((event) => snapshot(event).counters.inputTokens), [atLeast(101_300)]);
  const gap = usageOf(await run(session, 'report-gap'));
  assert.deepEqual(gap.map((event) => event.payload.measurement), [{ kind: 'unavailable', reasons: ['not_reported'] }]);
  const accumulated = usageOf(await run(session, 'after-compaction'))[0];
  const last = snapshot(accumulated);
  assert.equal(last.revision, 3);
  assert.deepEqual(last.counters.inputTokens, atLeast(103_900, 'not_reported', 'coverage_unknown'));
  assert.deepEqual(last.counters.outputTokens, atLeast(1_093, 'not_reported', 'coverage_unknown'));
  assert.deepEqual(last.counters.modelCalls, atLeast(3, 'not_reported', 'coverage_unknown'));
  const binding = session.binding;
  await session.close({ reason: 'other' });
  const { resumption } = (await harness.instance).adapter;
  assert.ok(resumption.kind === 'supported');
  const resumed = await resumption.resumeSession({ ...grokBuildSessionContext(undefined, harness.workspaceRoot),
    sessionId: parseAgentSessionId('after-resume-usage'), binding });
  try {
    assert.equal(resumed.binding.conversationId, binding.conversationId);
    const restarted = usageOf(await run(resumed, 'fresh-materialization'))[0];
    assert.notEqual(restarted?.payload.scope.scopeId, accumulated?.payload.scope.scopeId);
    const next = snapshot(restarted);
    assert.deepEqual(next.origin, { kind: 'fresh_zero', cause: 'initial' });
    assert.equal(next.revision, 0);
    assert.deepEqual(next.counters.inputTokens, atLeast(2_600));
  } finally {
    await resumed.close({ reason: 'other' });
  }
});

test('overflow refuses an unrepresentable usage observation and closes native work without publishing a corrupt total', async (t) => {
  let nativePrompts = 0;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    async onPrompt(turn) {
      complete(turn, totals(1, ++nativePrompts === 1 ? Number.MAX_SAFE_INTEGER : 1));
      return stop(turn);
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.openSession();
  const prior = snapshot(usageOf(await run(session, 'maximum-representable'))[0]);
  assert.deepEqual(prior.counters.outputTokens, atLeast(Number.MAX_SAFE_INTEGER));
  const outputs: AgentEvent[] = [];
  await assert.rejects(async () => {
    for await (const output of session.startTurn({ ...grokBuildTurnCommand(), turnId: parseAgentTurnId('overflow-usage') }).outputs) {
      if (output.kind === 'event') outputs.push(output.event);
    }
  }, hasUncertainUsageCause('usage_invalid'));
  assert.deepEqual(usageOf(outputs), []);
  assert.deepEqual(harness.peer.terminations, [1]);
});

test('the Grok usage series retains 4,096 distinct prompt identities and rejects another without evicting earlier prompts', () => {
  const series = createGrokBuildTokenUsage();
  const totals = { inputTokens: 1, cachedReadTokens: 0, cacheCreationTokens: 0, outputTokens: 1, reasoningTokens: 0,
    modelCalls: 1, models: ['grok-4.7'] };
  for (let index = 0; index < 4_095; index += 1) series.observe(`native-${index}`, totals);
  const last = series.observe('native-4095', totals).measurement;
  assert.ok(last.kind === 'snapshot');
  assert.deepEqual(last.counters.inputTokens, atLeast(4_096));
  assert.throws(() => series.observe('native-4096', totals), { code: 'usage_capacity_exceeded' });
  assert.throws(() => series.observe('native-0', totals), { code: 'usage_identity_conflict' });
});
