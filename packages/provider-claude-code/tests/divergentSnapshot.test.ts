// ------------------------------------------------------------------------------------------------
//                divergentSnapshot.test.ts - An assistant frame that extends, or disagrees with, its stream (checklist 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording } from './support/recordings.js';

const KEY = 'sk-ant-api03-FAKE-divergent-key-0000';
const STREAMED = 'The capital of Fr';

/** structured-output's first block: one delta carrying `STREAMED`, then an assistant frame with `final`. */
async function block(t: Parameters<typeof openTestInstance>[0], final: string, options: Partial<ClaudeCodeProviderOptions> = {}) {
  const fixture = editedRecording('structured-output', (events) => {
    events[11]!.message.event.delta.text = STREAMED;
    events[14]!.message.message.content[0].text = final;
    return [...events.slice(0, 12), ...events.slice(14)];
  });
  const { instance, directory } = await openTestInstance(t, [fixture], options);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  await session.close({ reason: 'shutdown' });
  return turn.events;
}

const deltas = (events: readonly AgentEvent[], itemId: string) => events.filter((event) => event.type === 'content.delta'
  && (event.payload as { itemId: string }).itemId === itemId).map((event) => (event.payload as { delta: string }).delta).join('');
const firstItem = (events: readonly AgentEvent[]) => (events.find((event) => event.type === 'item.started'
  && (event.payload as { itemKind: string }).itemKind === 'assistant_message')!.payload as { itemId: string }).itemId;
const completion = (events: readonly AgentEvent[], itemId: string) => events.find((event) => event.type === 'item.completed'
  && (event.payload as { itemId: string }).itemId === itemId)?.payload as { summary?: string } | undefined;

test('an assistant frame that extends the streamed text publishes only its remainder, once', { timeout: 20_000 }, async (t) => {
  const events = await block(t, `${STREAMED}ance is Paris.`);
  const itemId = firstItem(events);
  assert.equal(deltas(events, itemId), 'The capital of France is Paris.');
  assert.equal(completion(events, itemId)?.summary, undefined);
});

test('an assistant frame that disagrees with the stream keeps the deltas and becomes the item\'s final value', { timeout: 20_000 }, async (t) => {
  const events = await block(t, 'Paris is the capital of France.');
  const itemId = firstItem(events);
  assert.equal(deltas(events, itemId), STREAMED);
  assert.equal(completion(events, itemId)?.summary, 'Paris is the capital of France.');
});

test('a disagreeing frame longer than a summary holds is published whole as a sibling item', { timeout: 20_000 }, async (t) => {
  const long = `Paris. ${'a long revision '.repeat(Math.ceil(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH / 16) + 10)}`;
  const events = await block(t, long);
  const itemId = firstItem(events);
  assert.equal(deltas(events, itemId), STREAMED);
  assert.equal(completion(events, itemId)?.summary, undefined);
  assert.equal(deltas(events, `${itemId}:final`), long);
  assert.ok(completion(events, `${itemId}:final`));
});

test('a disagreeing frame holding a credential is published through the guard', { timeout: 20_000 }, async (t) => {
  const events = await block(t, `Paris, says ${KEY}.`, { credentials: { apiKey: KEY } });
  assert.equal(completion(events, firstItem(events))?.summary, 'Paris, says [REDACTED].');
  assert.equal(JSON.stringify(events).includes(KEY), false);
});
