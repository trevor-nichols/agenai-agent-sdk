// ------------------------------------------------------------------------------------------------
//                repeatedEvents.test.ts - Only an identical terminal repeat is dropped; a repeated start is a piece (checklist 4)
// ------------------------------------------------------------------------------------------------
// Recordings with one native event repeated after it: an identical assistant frame, tool result or hook response is a replay,
// dropped and reported; a changed one is published; a repeated start (a stream block's, a tool call's, a hook's, a subagent
// run's) opens a separate piece, and the earlier keeps what it published.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { collaborationNodes, editedRecording, type RecordedEvent } from './support/recordings.js';

async function replayed(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture, turns = 1) {
  const { instance, directory, diagnostics } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const events: AgentEvent[] = [];
  for (let turn = 1; turn <= turns; turn += 1) events.push(...(await runTestTurn(session as never, 'Go.', approve('allow-once'), `turn-${turn}`)).events);
  await session.close({ reason: 'shutdown' });
  return { events, reasons: (diagnostics as { reasonCode?: string }[]).map((entry) => entry.reasonCode) };
}

/** `name` with a copy of its first event `matching` (changed by `change`) inserted after the first event `after` it matches. */
function repeated(name: string, matching: (event: RecordedEvent) => boolean, change: (message: RecordedEvent) => void = () => undefined,
  after: (event: RecordedEvent) => boolean = matching): ClaudeCodeSdkFixture {
  return editedRecording(name, (events) => {
    const original = events.findIndex(matching);
    assert.ok(original >= 0, `${name} has the event`);
    const position = events.findIndex((event, index) => index >= original && after(event));
    assert.ok(position >= 0, `${name} has the event the copy follows`);
    const copy = structuredClone(events[original]!);
    change(copy.message);
    events.splice(position + 1, 0, copy);
  });
}

const payloadOf = (event: AgentEvent) => event.payload as { itemId?: string; itemKind?: string; status?: string; delta?: string };
const startedIds = (events: readonly AgentEvent[], prefix: string) => events
  .filter((event) => event.type === 'item.started' && String(payloadOf(event).itemId).startsWith(prefix)).map((event) => payloadOf(event).itemId!);
const deltas = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'content.delta').map((event) => payloadOf(event).delta).join('');

const assistantFrame = (event: RecordedEvent) => event.message?.type === 'assistant'
  && (event.message.message?.content ?? []).some((block: { type?: string }) => block.type === 'text');
const toolResult = (event: RecordedEvent) => event.message?.type === 'user'
  && (event.message.message?.content ?? []).some?.((block: { type?: string }) => block.type === 'tool_result');
const blockStart = (type: string) => (event: RecordedEvent) => event.message?.type === 'stream_event'
  && event.message.event?.type === 'content_block_start' && event.message.event.content_block?.type === type;

test('an identical assistant frame repeated is dropped and reported; a changed one under the same identity is published', { timeout: 30_000 }, async (t) => {
  const same = await replayed(t, repeated('structured-output', assistantFrame));
  assert.ok(same.reasons.includes('claude_code_frame_replayed'));
  const changed = await replayed(t, repeated('structured-output', assistantFrame, (message) => {
    message.message.content = [{ type: 'text', text: 'A changed frame, under the same identity.' }];
  }));
  assert.ok(!changed.reasons.includes('claude_code_frame_replayed'));
  assert.ok(deltas(changed.events).includes('A changed frame, under the same identity.'), 'nothing Claude sent is lost');
});

test('an identical tool result repeated is dropped and reported; the same text with another error flag is a later result of its own', { timeout: 30_000 }, async (t) => {
  const same = await replayed(t, repeated('native-turn', toolResult));
  assert.ok(same.reasons.includes('claude_code_tool_result_replayed'));
  assert.deepEqual(startedIds(same.events, 'claude-tool:').filter((id) => id.includes(':result:')), []);
  const flagged = await replayed(t, repeated('native-turn', toolResult, (message) => {
    for (const block of message.message.content) if (block.type === 'tool_result') block.is_error = true;
  }));
  assert.ok(!flagged.reasons.includes('claude_code_tool_result_replayed'));
  const later = startedIds(flagged.events, 'claude-tool:').filter((id) => id.includes(':result:'));
  assert.equal(later.length, 1, 'published under the native call ID as a result of its own');
  const completed = flagged.events.find((event) => event.type === 'item.completed' && payloadOf(event).itemId === later[0]);
  assert.equal(payloadOf(completed!).status, 'failed');
});

test('a repeated stream block start opens a separate item, and the earlier keeps the text it streamed', { timeout: 30_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => {
    const start = events.findIndex(blockStart('text'));
    const delta = events.findIndex((event, index) => index > start && event.message?.event?.type === 'content_block_delta');
    const again = structuredClone(events[start]!);
    delete again.message.uuid;
    delete again.message.api_message_id;
    const more = structuredClone(events[delta]!);
    delete more.message.uuid;
    more.message.event.delta.text = 'Started again.';
    events.splice(delta + 1, 0, again, more);
  });
  const { events } = await replayed(t, fixture);
  const ids = startedIds(events, 'claude-message:').filter((id) => !id.endsWith(':final'));
  assert.ok(ids.some((id) => id.endsWith(':0')) && ids.some((id) => id.endsWith(':0:start:2')), JSON.stringify(ids));
  assert.ok(deltas(events).includes('Started again.'));
});

test('a repeated tool call start opens a separate item for the call', { timeout: 30_000 }, async (t) => {
  const { events } = await replayed(t, repeated('native-turn', blockStart('tool_use'), (message) => { delete message.uuid; delete message.api_message_id; }));
  const ids = startedIds(events, 'claude-tool:');
  assert.ok(ids.some((id) => id.endsWith(':start:2')), JSON.stringify(ids));
});

test('a stream start resent at its native block position does not open a second tool', async (t) => {
  const { events, reasons } = await replayed(t, repeated('native-turn', blockStart('tool_use'), (message) => {
    message.uuid = '00000000-0000-4000-8000-000000099999';
  }));
  assert.ok(reasons.includes('claude_code_frame_replayed'));
  assert.ok(!startedIds(events, 'claude-tool:').some((id) => id.endsWith(':start:2')));
});

const response = (event: RecordedEvent) => event.message?.type === 'system' && event.message.subtype === 'hook_response';

test('a hook\'s identical response repeated is dropped and reported', { timeout: 30_000 }, async (t) => {
  const same = await replayed(t, repeated('subagents', response));
  assert.ok(same.reasons.includes('claude_code_frame_replayed'));
});

test('a longer hook result opens a new piece containing only the extra output', async (t) => {
  const first = 'hook output';
  const fixture = editedRecording('subagents', (events) => {
    const index = events.findIndex((event) => response(event) && event.message.outcome === 'success');
    const original = events[index]!.message;
    original.output = first;
    const more = structuredClone(events[index]!);
    more.message.output = first + ' extended';
    const older = structuredClone(events[index]!);
    older.message.output = 'hook';
    events.splice(index + 1, 0, older, more);
  });
  const { events } = await replayed(t, fixture);
  const extension = events.find((event) => event.type === 'content.delta' && event.payload.delta === ' extended');
  assert.ok(extension && extension.type === 'content.delta' && extension.payload.itemId.endsWith(':start:3'));
  assert.ok(!events.some((event) => event.type === 'content.delta' && event.payload.itemId.endsWith(':start:2') && event.payload.delta === 'hook'));
});

test('a hook started again after it completed is a separate item', { timeout: 30_000 }, async (t) => {
  const hookId = editedRecording('subagents', () => undefined).events.find((event) => response(event as RecordedEvent))!.message as { hook_id: string };
  const startedAgain = await replayed(t, repeated('subagents', (event) => event.message?.type === 'system' && event.message.subtype === 'hook_started'
    && event.message.hook_id === hookId.hook_id, (message) => { delete message.uuid; }, (event) => response(event) && event.message.hook_id === hookId.hook_id));
  assert.deepEqual(startedIds(startedAgain.events, `claude-hook:${hookId.hook_id}`), [`claude-hook:${hookId.hook_id}`, `claude-hook:${hookId.hook_id}:start:2`]);
});

test('a subagent run started again after it settled is a separate node', { timeout: 30_000 }, async (t) => {
  const taskStarted = (event: RecordedEvent) => event.message?.type === 'system' && event.message.subtype === 'task_started' && event.message.task_type !== 'local_bash';
  const first = editedRecording('subagents', () => undefined).events.find((event) => taskStarted(event as RecordedEvent))!.message as { task_id: string };
  const settled = (event: RecordedEvent) => event.message?.type === 'system' && event.message.subtype === 'task_notification' && event.message.task_id === first.task_id;
  const { events } = await replayed(t, repeated('subagents', (event) => taskStarted(event) && event.message.task_id === first.task_id, (message) => { delete message.uuid; }, settled), 2);
  const ids = [...new Set(collaborationNodes(events).map((node) => node.collaborationId as string))].filter((id) => id.startsWith(`claude-task:${first.task_id}:`));
  assert.ok(ids.length >= 2 && ids.some((id) => id.includes(':start:')), JSON.stringify(ids));
});
