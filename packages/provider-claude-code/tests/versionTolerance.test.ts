// ------------------------------------------------------------------------------------------------
//                versionTolerance.test.ts - Older and newer Claude Code shapes route the same (D36, checklist 10)
// ------------------------------------------------------------------------------------------------
// A result naming no prompt (older producers, the SDK documents) settles the turn Claude began, and
// only that one: Claude emits exactly one result per turn, after the turn's messages. An additive member
// on a message envelope never changes how the message routes.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording, type RecordedEvent } from './support/recordings.js';

const unstamped = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(unstamped);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'user_message_uuid' && key !== 'user_message_uuids')
    .map(([key, entry]) => [key, unstamped(entry)]));
};
/** As an older Claude Code writes it: no frame names its prompt, and no command lifecycle. */
const olderProducer = (events: RecordedEvent[]) => events
  .filter((event) => event.kind !== 'message' || (event.message as { type?: string }).type !== 'command_lifecycle')
  .map((event) => (event.kind === 'message' ? { ...event, message: unstamped(event.message) } : event)) as RecordedEvent[];

async function turn(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture) {
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const record = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  await session.close({ reason: 'shutdown' });
  return record.events;
}
const completion = (events: readonly AgentEvent[]) => events.find((event) => event.type === 'turn.completed')?.payload as { outcome?: string } | undefined;

test('a result naming no prompt, from an older producer, settles the turn Claude began', { timeout: 30_000 }, async (t) => {
  const events = await turn(t, editedRecording('structured-output', olderProducer));
  assert.equal(completion(events)?.outcome, 'completed');
  assert.equal(events.at(-1)?.type, 'turn.completed');
});

test('an unstamped result whose origin kind this build does not declare follows the documented ordering and settles the turn', { timeout: 30_000 }, async (t) => {
  for (const kind of ['future_human_origin', 'unclassified', 'human']) {
    const events = await turn(t, editedRecording('structured-output', (recorded) => olderProducer(recorded).map((event) =>
      event.kind === 'message' && (event.message as { type?: string }).type === 'result'
        ? { ...event, message: { ...(event.message as object), origin: { kind } } } : event)));
    assert.equal(completion(events)?.outcome, 'completed', kind);
  }
});

test('an unstamped result Claude declares for a turn it started itself never settles the application\'s turn', { timeout: 30_000 }, async (t) => {
  const events = await turn(t, editedRecording('structured-output', (recorded) => {
    const older = olderProducer(recorded);
    const at = older.findIndex((event) => event.kind === 'message' && (event.message as { type?: string }).type === 'result');
    const result = older[at]!;
    // Failed, so settling the application's turn with it would publish that turn as failed.
    const notification = { ...result, message: { ...(result.message as object), uuid: '00000000-0000-4000-8000-0000000e0002',
      origin: { kind: 'task-notification' }, subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools',
      result: undefined, errors: ['A background task failed.'] } };
    return [...older.slice(0, at), notification, ...older.slice(at)];
  }));
  assert.equal(completion(events)?.outcome, 'completed');
  assert.equal(events.filter((event) => event.type === 'turn.completed').length, 1);
});

test('an unstamped result of a turn Claude was already running, before this turn began, never settles this turn', { timeout: 30_000 }, async (t) => {
  const events = await turn(t, editedRecording('structured-output', (recorded) => {
    const older = olderProducer(recorded);
    const result = older.find((event) => event.kind === 'message' && (event.message as { type?: string }).type === 'result')!;
    // An earlier turn that failed: settling this turn with it would publish this turn as failed.
    const earlier = { ...result, message: { ...(result.message as object), uuid: '00000000-0000-4000-8000-0000000e0001', subtype: 'error_during_execution',
      is_error: true, terminal_reason: 'aborted_tools', result: undefined, errors: ['An earlier turn failed.'] } };
    const init = older.findIndex((event) => event.kind === 'message' && (event.message as { subtype?: string }).subtype === 'init');
    return [...older.slice(0, init), earlier, ...older.slice(init)];
  }));
  assert.equal(completion(events)?.outcome, 'completed');
  assert.ok(events.some((event) => event.type === 'content.delta'), 'the turn\'s own text arrived before its result');
});

test('an additive subtype on every assistant envelope of the web recording routes exactly as before', { timeout: 30_000 }, async (t) => {
  const kinds = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'item.started')
    .map((event) => (event.payload as { itemKind: string }).itemKind);
  const baseline = kinds(await turn(t, editedRecording('web', (events) => events)));
  const widened = kinds(await turn(t, editedRecording('web', (events) => events.map((event) => event.kind === 'message'
    && (event.message as { type?: string }).type === 'assistant' ? { ...event, message: { ...(event.message as object), subtype: 'future_kind' } } : event))));
  assert.ok(baseline.includes('web_search'));
  assert.deepEqual(widened, baseline);
});

// Without the stream events, which start the same items on their own, every item comes from an assistant envelope: one an additive
// subtype turned into an unknown kind would drop them.
test('an additive subtype on every assistant envelope routes exactly as before when no stream event starts its items', { timeout: 30_000 }, async (t) => {
  const type = (event: RecordedEvent) => (event.kind === 'message' ? (event.message as { type?: string }).type : undefined);
  const unstreamed = (events: RecordedEvent[]) => events.filter((event) => type(event) !== 'stream_event');
  const kinds = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'item.started')
    .map((event) => (event.payload as { itemKind: string }).itemKind);
  const baseline = kinds(await turn(t, editedRecording('web', unstreamed)));
  const widened = kinds(await turn(t, editedRecording('web', (events) => unstreamed(events).map((event) => (type(event) === 'assistant'
    ? { ...event, message: { ...(event.message as object), subtype: 'future_kind' } } : event)))));
  assert.ok(baseline.includes('web_search'), 'the assistant envelopes alone start the web search item');
  assert.deepEqual(widened, baseline);
});
