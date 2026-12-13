// ------------------------------------------------------------------------------------------------
//                events.test.ts - Event taxonomy, strictness, bytes, and round-trip coverage
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_EVENT_TYPES,
  AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT,
  AGENT_ITEM_FINAL_CONTENT_CHUNKS_LIMIT,
  AGENT_PROTOCOL_EVENT_BYTES_LIMIT,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  AGENT_PROTOCOL_VERSION,
  agentProtocolSerializedJsonBytes,
  parseAgentEvent,
  safeParseAgentEvent,
} from '../src/public/index.js';
import { eventFixtureCorpus, protocolTimestamp } from './fixtures.js';

const finalItem = (finalContent: readonly unknown[], type = 'item.completed', status = 'completed') => ({
  protocolVersion: AGENT_PROTOCOL_VERSION,
  sessionId: 'session:final',
  turnId: 'turn:final',
  occurredAt: protocolTimestamp,
  type,
  payload: { itemId: 'item:final', itemKind: 'command_execution', status, finalContent },
});
const finalChunk = (chunkIndex: number, text = 'capture', streamKind = 'command_output') => ({ streamKind, chunkIndex, text });

test('final content uses bounded chunks and a separate 1 MiB UTF-8 budget', () => {
  assert.equal(AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT, 1_048_576);
  const capture = '\u0000'.repeat(1_048_576);
  const entries = Array.from({ length: Math.ceil(capture.length / 4000) }, (_, index) =>
    finalChunk(index, capture.slice(index * 4000, (index + 1) * 4000)));
  const event = finalItem(entries);
  assert.ok(agentProtocolSerializedJsonBytes(event) > AGENT_PROTOCOL_EVENT_BYTES_LIMIT);
  assert.deepEqual(parseAgentEvent(event), event);
  assert.equal(safeParseAgentEvent(finalItem([...entries, finalChunk(entries.length, 'a')])).success, false);
  assert.equal(safeParseAgentEvent(finalItem([finalChunk(0, 'x'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH + 1))])).success, false);

  const multibyte = Array.from({ length: 263 }, (_, index) =>
    finalChunk(index, '🧪'.repeat(1000)));
  assert.equal(safeParseAgentEvent(finalItem(multibyte)).success, false);
  const tooMany = Array.from({ length: AGENT_ITEM_FINAL_CONTENT_CHUNKS_LIMIT + 1 }, (_, partIndex) =>
    ({ ...finalChunk(0, '', 'reasoning_summary'), partIndex }));
  assert.equal(safeParseAgentEvent(finalItem(tooMany)).success, false);
});

test('final content belongs to a terminal item and orders each part and chunk', () => {
  const part = (partIndex: number, chunkIndex: number) => ({ ...finalChunk(chunkIndex, 'thought', 'reasoning_summary'), partIndex });
  const valid = [finalChunk(0), finalChunk(1), part(0, 0), part(2, 0), part(2, 1)];
  assert.deepEqual(parseAgentEvent(finalItem(valid)), finalItem(valid));
  for (const chunks of [
    [finalChunk(1)],
    [finalChunk(0), finalChunk(2)],
    [finalChunk(0), finalChunk(0)],
    [part(1, 0), part(0, 0)],
    [part(0, 0), finalChunk(0)],
    [{ ...finalChunk(0), partIndex: 0 }],
    [{ streamKind: 'command_output', text: 'capture' }],
  ]) assert.equal(safeParseAgentEvent(finalItem(chunks)).success, false);
  for (const type of ['item.started', 'item.updated']) {
    assert.equal(safeParseAgentEvent(finalItem(valid, type)).success, false);
  }
  assert.equal(safeParseAgentEvent(finalItem(valid, 'item.completed', 'unknown')).success, false);
});

test('provider retry observations preserve absent counters and validate reported retry ordinals', () => {
  const event = {
    protocolVersion: AGENT_PROTOCOL_VERSION,
    sessionId: 'session:retry',
    turnId: 'turn:retry',
    occurredAt: protocolTimestamp,
    type: 'runtime.retrying',
    payload: {
      owner: 'provider',
      error: {
        category: 'overloaded',
        code: 'provider_busy',
        message: 'The provider is retrying its request.',
        recovery: { kind: 'retry' },
      },
    },
  } as const;
  assert.deepEqual(parseAgentEvent(event), event);
  for (const counters of [
    { attempt: 1 },
    { maxAttempts: 2 },
    { attempt: 2, maxAttempts: 2, delayMs: 0 },
    { attempt: Number.MAX_SAFE_INTEGER, maxAttempts: Number.MAX_SAFE_INTEGER, delayMs: Number.MAX_SAFE_INTEGER },
  ]) {
    const input = { ...event, payload: { ...event.payload, ...counters } };
    assert.deepEqual(parseAgentEvent(input), input);
  }
  for (const counters of [
    { attempt: 0 },
    { attempt: -1 },
    { attempt: 1.5 },
    { attempt: Number.MAX_SAFE_INTEGER + 1 },
    { maxAttempts: -1 },
    { maxAttempts: 0 },
    { maxAttempts: 1.5 },
    { maxAttempts: Number.MAX_SAFE_INTEGER + 1 },
    { attempt: 1, maxAttempts: 0 },
    { attempt: 3, maxAttempts: 2 },
    { delayMs: -1 },
    { delayMs: 0.5 },
    { delayMs: Number.POSITIVE_INFINITY },
    { delayMs: Number.MAX_SAFE_INTEGER + 1 },
    { owner: 'host' },
    { requestId: 'native-request' },
  ]) {
    assert.equal(safeParseAgentEvent({ ...event, payload: { ...event.payload, ...counters } }).success, false);
  }
  const { turnId: _turnId, ...sessionOnly } = event;
  assert.equal(safeParseAgentEvent(sessionOnly).success, false);
});

test('the fixture corpus covers every provider-observed event discriminant', () => {
  assert.deepEqual(
    eventFixtureCorpus.map((event) => event.type).sort(),
    [...AGENT_EVENT_TYPES].sort(),
  );
  for (const fixture of eventFixtureCorpus) {
    const parsed = parseAgentEvent(fixture);
    const serialized = JSON.stringify(parsed);
    const roundTripped = parseAgentEvent(JSON.parse(serialized));
    assert.equal(JSON.stringify(roundTripped), serialized, fixture.type);
  }
});

test('events reject unsupported versions, unknown fields, and product coordinates', () => {
  const base = eventFixtureCorpus[0];
  for (const invalid of [
    { ...base, protocolVersion: 10 },
    { ...base, protocolVersion: 9 },
    { ...base, protocolVersion: 8 },
    { ...base, protocolVersion: 2 },
    { ...base, protocolVersion: 1 },
    { ...base, unexpected: true },
    { ...base, teamId: 1 },
    { ...base, workspaceId: 2 },
    { ...base, assignedUserId: 3 },
    { ...base, providerInstanceId: 4 },
    { ...base, visibility: 'member' },
    { ...base, sequence: 1 },
    { ...base, type: 'runtime.warning', payload: { code: 'warning', message: 'Warning.', retryable: true } },
    {
      ...base,
      type: 'runtime.error',
      payload: { error: { code: 'turn_failed', message: 'Failed.', retryable: false } },
    },
  ]) {
    assert.equal(safeParseAgentEvent(invalid).success, false);
  }
});

test('events enforce reference, state, terminal, progress, and byte invariants', () => {
  const base = {
    protocolVersion: 14,
    sessionId: 'session:1',
    turnId: 'turn:1',
    occurredAt: protocolTimestamp,
  };
  for (const invalid of [
    { ...eventFixtureCorpus[0], providerRefs: {} },
    {
      ...base,
      type: 'turn.state_changed',
      payload: { state: 'waiting_for_request' },
    },
    {
      ...base,
      type: 'turn.completed',
      payload: { outcome: 'failed' },
    },
    {
      ...base,
      type: 'progress.updated',
      payload: {
        progressId: 'progress:1',
        kind: 'task',
        phase: 'updated',
        current: 2,
        total: 1,
      },
    },
    {
      ...base,
      type: 'content.delta',
      payload: {
        itemId: 'item:1',
        streamKind: 'assistant_text',
        delta: 'x'.repeat(AGENT_PROTOCOL_EVENT_BYTES_LIMIT),
      },
    },
  ]) {
    assert.equal(safeParseAgentEvent(invalid).success, false);
  }

  const valid = parseAgentEvent(eventFixtureCorpus[6]);
  assert.ok(
    agentProtocolSerializedJsonBytes(valid) < AGENT_PROTOCOL_EVENT_BYTES_LIMIT,
  );
});

test('retry, runtime-error, and failed-turn events preserve shared failure refinements', () => {
  const error = {
    category: 'quota_exhausted',
    code: 'allowance_exhausted',
    message: 'The included allowance was exhausted.',
    recovery: {
      kind: 'wait_for_quota',
      quota: { sourceId: 'source:1', poolId: 'pool:1', windowId: 'window:1', observedAt: protocolTimestamp },
    },
  } as const;
  for (const [type, payload] of [
    ['runtime.retrying', { owner: 'provider', error }],
    ['runtime.error', { error }],
    ['turn.completed', { outcome: 'failed', error, structuredOutput: { kind: 'not_requested' } }],
  ] as const) {
    const event = {
      protocolVersion: 14, sessionId: 'session:1', turnId: 'turn:1',
      occurredAt: protocolTimestamp, type, payload,
    };
    assert.deepEqual(parseAgentEvent(event), event);
    assert.equal(safeParseAgentEvent({
      ...event, payload: { ...payload, error: { ...error, category: 'execution_limit' } },
    }).success, false, type);
  }
});

test('events reject noncanonical identifiers and diagnostic strings', () => {
  const base = {
    protocolVersion: 14,
    sessionId: 'session:1',
    turnId: 'turn:1',
    occurredAt: protocolTimestamp,
  } as const;
  const invalidEvents = [
    {
      ...base,
      type: 'progress.updated',
      payload: {
        progressId: ' progress:1 ',
        kind: 'task',
        phase: 'started',
      },
    },
    {
      ...base,
      type: 'turn.plan.updated',
      payload: {
        steps: [
          { stepId: ' step:1 ', text: 'Inspect files', status: 'pending' },
        ],
      },
    },
    {
      ...base,
      type: 'item.started',
      payload: {
        itemId: 'item:1',
        itemKind: 'mcp_tool_call',
        status: 'in_progress',
        details: { serverName: ' server ' },
      },
    },
    {
      ...base,
      type: 'runtime.warning',
      payload: { code: ' warning ', message: 'Warning.' },
    },
    {
      ...base,
      type: 'runtime.warning',
      payload: { code: 'warning', message: ' Warning. ' },
    },
    {
      ...base,
      type: 'runtime.error',
      payload: {
        error: {
          code: 'turn_failed',
          message: 'Turn failed.',
          category: 'unknown',
          recovery: { kind: 'unknown' },
          context: { operation: ' execute ' },
        },
      },
    },
    {
      ...base,
      type: 'provider.diagnostic',
      payload: { code: ' diagnostic ', message: 'Provider notice.' },
    },
  ] as const;

  for (const invalidEvent of invalidEvents) {
    assert.equal(safeParseAgentEvent(invalidEvent).success, false);
  }
});

test('plan snapshots preserve canceled status and optional canonical priority', () => {
  const base = {
    protocolVersion: 14,
    sessionId: 'session:plan-semantics',
    turnId: 'turn:plan-semantics',
    occurredAt: protocolTimestamp,
    type: 'turn.plan.updated',
  } as const;
  const parsed = parseAgentEvent({
    ...base,
    payload: {
      steps: [
        {
          stepId: 'step:canceled',
          text: 'No longer required',
          status: 'canceled',
          priority: 'low',
        },
        {
          stepId: 'step:unprioritized',
          text: 'Preserve absent priority',
          status: 'pending',
        },
      ],
    },
  });
  assert.equal(parsed.type, 'turn.plan.updated');
  if (parsed.type !== 'turn.plan.updated') return;
  assert.equal(parsed.payload.steps[0]?.status, 'canceled');
  assert.equal(parsed.payload.steps[0]?.priority, 'low');
  assert.equal(parsed.payload.steps[1]?.priority, undefined);

  for (const step of [
    {
      stepId: 'step:cancelled',
      text: 'Reject provider spelling',
      status: 'cancelled',
    },
    {
      stepId: 'step:urgent',
      text: 'Reject provider priority',
      status: 'pending',
      priority: 'urgent',
    },
  ]) {
    assert.equal(
      safeParseAgentEvent({ ...base, payload: { steps: [step] } }).success,
      false,
    );
  }
});

test('request unavailability preserves exact turn identity and accepts only closed native reasons', () => {
  const base = {
    protocolVersion: 14, type: 'request.unavailable', sessionId: 'session:1', turnId: 'turn:1',
    occurredAt: protocolTimestamp, payload: { requestId: 'request:1', reason: 'withdrawn' },
  };
  for (const reason of ['withdrawn', 'expired', 'unknown']) {
    const input = { ...base, payload: { ...base.payload, reason } };
    assert.deepEqual(parseAgentEvent(input), input);
    assert.deepEqual(parseAgentEvent(JSON.parse(JSON.stringify(input))), input);
  }
  const { turnId: _turnId, ...withoutTurn } = base;
  for (const invalid of [
    withoutTurn,
    { ...base, protocolVersion: 11 },
    { ...base, payload: { ...base.payload, reason: 'host_timeout' } },
    { ...base, payload: { ...base.payload, nativeRequestId: 'hidden' } },
    { ...base, payload: { ...base.payload, requestId: '' } },
    { ...base, requestId: 'request:1' },
  ]) assert.equal(safeParseAgentEvent(invalid).success, false);
});
