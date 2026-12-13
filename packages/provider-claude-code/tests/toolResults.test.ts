// ------------------------------------------------------------------------------------------------
//                toolResults.test.ts - Native tool result text through the public execution stream
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { listClaudeCodeFixtures, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording } from './support/cliPeer.js';
import { replayProgram } from './support/program.js';
import { editedRecording } from './support/recordings.js';
import { firedTimers, REPLAY_BOUND_MS, REPLAY_SUITE_MS, replayFixture, replayPeer, timerFailures, type ReplayResult } from './support/replay.js';

interface RecordedBlock {
  readonly type?: string;
  readonly tool_use_id?: string;
  readonly content?: string | readonly { readonly type: string; readonly text?: string }[];
}
interface RecordedMessage {
  readonly type?: string;
  readonly isReplay?: boolean;
  readonly message?: { readonly content?: string | readonly RecordedBlock[] };
  readonly tool_use_result?: unknown;
}

function checkToolText(fixture: ClaudeCodeSdkFixture, replay: ReplayResult, recordedText = (text: string) => text): number {
  assert.deepEqual(timerFailures(fixture.scenario, { replay }), []);
  const events = replay.outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
  const items = Map.groupBy(events.flatMap((event, index) => event.type === 'item.started' && event.providerRefs?.itemId
    ? [{ ...event.payload, nativeId: event.providerRefs.itemId, index }] : []), (item) => String(item.nativeId));
  let checked = 0;
  for (const entry of fixture.events) {
    if (entry.kind !== 'message') continue;
    const frame = entry.message as RecordedMessage;
    const content = frame.message?.content;
    if (frame.type !== 'user' || frame.isReplay || !Array.isArray(content)) continue;
    for (const block of content as readonly RecordedBlock[]) {
      if (block.type !== 'tool_result' || !block.tool_use_id) continue;
      const native = typeof block.content === 'string' ? [block.content] : (block.content ?? [])
        .flatMap((part) => part.type === 'text' && part.text ? [part.text] : []);
      const result = frame.tool_use_result as { stdout?: string; stderr?: string; result?: string } | string | undefined;
      const extra = typeof result === 'string' ? [result] : [result?.stdout, result?.stderr, result?.result];
      const want = [...native, ...extra].filter((text): text is string => typeof text === 'string' && text.length > 0);
      if (!want.length) continue;
      const id = block.tool_use_id;
      const item = items.get(id)?.at(-1);
      assert.ok(item, `${fixture.scenario}/${id}: result has its own started item`);
      const streamKind = item.itemKind === 'command_execution' ? 'command_output' : item.itemKind === 'file_change' ? 'file_change_output' : 'unknown';
      const end = events.findIndex((event) => event.type === 'item.completed' && event.payload.itemId === item.itemId);
      assert.ok(end > item.index, `${fixture.scenario}/${id}: item settles after start`);
      const chunks = events.slice(item.index + 1, end).flatMap((event) =>
        event.type === 'content.delta' && event.payload.itemId === item.itemId && event.payload.streamKind === streamKind
          ? [event.payload.delta] : []);
      const shown = chunks.join('');
      assert.ok(chunks.every((chunk) => chunk.length <= AGENT_PROTOCOL_TEXT_MAX_LENGTH));
      for (const text of want) {
        assert.ok(shown.includes(recordedText(text)), `${fixture.scenario}/${id}: missing ${text.length} UTF-16 code units on ${streamKind}`);
        checked += 1;
      }
    }
  }
  return checked;
}

test('recorded tool result text reaches its own item through the scripted SDK', { timeout: REPLAY_SUITE_MS }, async () => {
  const missing: string[] = [];
  let count = 0;
  for (const name of listClaudeCodeFixtures()) {
    const fixture = loadClaudeCodeFixture(name);
    const replay = await replayFixture(fixture);
    try {
      count += checkToolText(fixture, replay, (text) => text.replaceAll('/workspace/project', '/workspace'));
    } catch (error) {
      missing.push(error instanceof Error ? error.message : String(error));
    }
  }
  assert.deepEqual(missing, []);
  assert.ok(count > 30);
});

test('recorded web tool result text reaches its own item through the real SDK', { timeout: REPLAY_BOUND_MS }, async () => {
  const fixture = loadClaudeCodeFixture('web');
  const { behavior } = peerFromRecording(fixture);
  const replay = await replayPeer(behavior, replayProgram(fixture));
  assert.deepEqual(replay.errors, []);
  assert.equal(checkToolText(fixture, replay), 5);
});

test('web tool result parts share a credential stream until the item settles', { timeout: REPLAY_BOUND_MS }, async () => {
  const key = 'FAKE_MS011_TOOL_RESULT_CREDENTIAL';
  const long = 'x'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH + 200);
  const id = 'toolu_fake0003';
  const fixture = editedRecording('web', (events) => {
    const position = events.findIndex((event) => event.message?.message?.content?.[0]?.tool_use_id === id);
    const frame = events[position]!;
    const first = structuredClone(frame);
    const second = structuredClone(frame);
    first.message.tool_use_result = null;
    second.message.tool_use_result = null;
    first.message.message.content[0].content = [{ type: 'text', text: `${long}${key.slice(0, 8)}` }];
    first.message.message.content[0].is_error = 'not-yet-known';
    second.message.message.content[0].content = [{ type: 'text', text: key.slice(8) }, { type: 'text', text: ' tail' }];
    second.message.message.content[0].is_error = false;
    events.splice(position, 1, first, second);
  });
  const replay = await replayFixture(fixture, { credentials: { apiKey: key } });
  assert.deepEqual(firedTimers(replay), []);
  assert.deepEqual(replay.errors, []);
  const events = replay.outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
  const start = events.find((event) => event.type === 'item.started' && event.providerRefs?.itemId === id);
  assert.equal(start?.type, 'item.started');
  const itemId = start.payload.itemId;
  const end = events.findIndex((event) => event.type === 'item.completed' && event.payload.itemId === itemId);
  // The first result's update: the last before the item completes (the input Claude streams updates the item earlier).
  const update = events.slice(0, end).findLastIndex((event) => event.type === 'item.updated' && event.payload.itemId === itemId);
  assert.ok(update > 0 && end > update);
  const deltas = (from: number, to: number) => events.slice(from, to).flatMap((event) =>
    event.type === 'content.delta' && event.payload.itemId === itemId && event.payload.streamKind === 'unknown' ? [event.payload.delta] : []);
  assert.deepEqual(deltas(0, update), [long.slice(0, AGENT_PROTOCOL_TEXT_MAX_LENGTH), long.slice(AGENT_PROTOCOL_TEXT_MAX_LENGTH)]);
  assert.equal(deltas(update, end).join(''), '[REDACTED] tail');
});
