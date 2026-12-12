// ------------------------------------------------------------------------------------------------
//                streamSnapshot.test.ts - Streamed, then snapshotted: every character once, in order (checklist 4)
// ------------------------------------------------------------------------------------------------
// For every split point, the stream delivers the block's first characters and the `assistant` frame then
// brings the whole text. The block's published text must be Claude's text exactly: nothing dropped,
// nothing repeated, nothing reordered. Once for a main-thread block and once for a subagent's.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording, type RecordedEvent } from './support/recordings.js';

async function turns(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture, count: number) {
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const events: AgentEvent[] = [];
  for (let index = 1; index <= count; index += 1) events.push(...(await runTestTurn(session as never, 'Go.', approve('allow-once'), `turn-${index}`)).events);
  await session.close({ reason: 'shutdown' });
  return { events, directory };
}

/** The assistant text published for the item whose first delta starts like `text`. */
function published(events: readonly AgentEvent[], text: string): string {
  const deltas = events.filter((event) => event.type === 'content.delta' && (event.payload as { streamKind: string }).streamKind === 'assistant_text')
    .map((event) => event.payload as { itemId: string; delta: string });
  const itemId = deltas.find((delta) => text.startsWith(delta.delta.slice(0, 12)))?.itemId;
  return deltas.filter((delta) => delta.itemId === itemId).map((delta) => delta.delta).join('');
}

test('a main-thread block split at every point between stream and snapshot publishes each character once, in order', { timeout: 120_000 }, async (t) => {
  const text = (editedRecording('structured-output', () => undefined).events[14]!.message as RecordedEvent).message.content[0].text as string;
  for (let split = 0; split <= text.length; split += 1) {
    const fixture = editedRecording('structured-output', (events) => {
      const delta = structuredClone(events[11]!);
      delta.message.event.delta.text = text.slice(0, split);
      return [...events.slice(0, 11), ...(split > 0 ? [delta] : []), ...events.slice(14)];
    });
    const { events } = await turns(t, fixture, 1);
    assert.equal(published(events, text), text, `split at ${split}`);
  }
});

test('a subagent\'s block split at every point between stream and snapshot publishes each character once, in order', { timeout: 300_000 }, async (t) => {
  const SNAPSHOT = 153;
  const recorded = editedRecording('subagents', () => undefined).events[SNAPSHOT]!.message as RecordedEvent;
  // The double rewrites the recorded workspace path in whole strings only, so the block's text drops it.
  const text = (recorded.message.content[0].text as string).split('/workspace/project').join('the project');
  recorded.message.content[0].text = text;
  const frame = (uuid: string, event: RecordedEvent): RecordedEvent => ({ kind: 'message', message: {
    type: 'stream_event', event, session_id: recorded.session_id, agent_id: recorded.agent_id, parent_tool_use_id: recorded.parent_tool_use_id, uuid,
  } });
  for (let split = 0; split <= text.length; split += 1) {
    const fixture = editedRecording('subagents', (events) => [...events.slice(0, SNAPSHOT),
      frame('00000000-0000-4000-8000-0000000e0001', { type: 'message_start', message: { id: recorded.message.id, role: 'assistant', content: [] } }),
      frame('00000000-0000-4000-8000-0000000e0002', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
      ...(split > 0 ? [frame('00000000-0000-4000-8000-0000000e0003', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: text.slice(0, split) } })] : []),
      { ...events[SNAPSHOT]!, message: recorded },
      frame('00000000-0000-4000-8000-0000000e0004', { type: 'content_block_stop', index: 0 }),
      ...events.slice(SNAPSHOT + 1)]);
    const { events } = await turns(t, fixture, 2);
    assert.equal(published(events, text), text, `split at ${split}`);
  }
});
