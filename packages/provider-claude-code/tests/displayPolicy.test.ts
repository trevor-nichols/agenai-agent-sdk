// ------------------------------------------------------------------------------------------------
//                displayPolicy.test.ts - Claude's text unchanged, or the policy applied exactly once (D33)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { firedTimers, REPLAY_BOUND_MS, replayFixture } from './support/replay.js';

const IGNORED = new Set(['occurredAt', 'observationId', 'scopeId', 'populationId', 'requestId', 'containedIn', 'createdAt', 'updatedAt', 'terminalAt', 'itemId', 'conversationId', 'historyAnchor']);
const stable = (outputs: readonly unknown[]) => JSON.stringify(outputs, (key, value: unknown) => (IGNORED.has(key) ? undefined : value));

function streamText(outputs: readonly unknown[]): string {
  return (outputs as { kind: string; event?: { type: string; payload: { streamKind: string; delta: string } } }[])
    .filter((output) => output.kind === 'event' && output.event?.type === 'content.delta' && output.event.payload.streamKind === 'assistant_text')
    .map((output) => output.event!.payload.delta).join('');
}

test('without a policy every published text is Claude\'s own, whitespace and newlines included', { timeout: REPLAY_BOUND_MS }, async () => {
  const fixture = loadClaudeCodeFixture('native-turn');
  const recorded = fixture.events.flatMap((event) => {
    const message = event.message as { type?: string; parent_tool_use_id?: unknown; message?: { content?: { type: string; text?: string }[] } };
    return event.kind === 'message' && message.type === 'assistant' && !message.parent_tool_use_id
      ? (message.message?.content ?? []).filter((part) => part.type === 'text').map((part) => part.text!) : [];
  }).join('');
  const result = await replayFixture(fixture);
  assert.deepEqual(firedTimers(result), []);
  assert.equal(streamText(result.outputs), recorded);
  assert.ok(recorded.includes('\n\n'));
});

test('an identity policy publishes exactly what no policy publishes', { timeout: 2 * REPLAY_BOUND_MS }, async () => {
  const fixture = loadClaudeCodeFixture('subagents');
  const plain = await replayFixture(fixture);
  const identity = await replayFixture(fixture, { displayPolicy: (value) => value });
  assert.deepEqual([firedTimers(plain), firedTimers(identity)], [[], []]);
  assert.equal(stable(identity.outputs), stable(plain.outputs));
});

test('a non-idempotent policy is applied once to each raw value, before bounds', { timeout: REPLAY_BOUND_MS }, async () => {
  const fixture = loadClaudeCodeFixture('native-turn');
  const seen: string[] = [];
  const result = await replayFixture(fixture, { displayPolicy: (value, context) => {
    if (context.kind === 'display') seen.push(value);
    return context.kind === 'display' ? `${value}§` : value;
  } });
  assert.deepEqual(firedTimers(result), []);
  assert.equal(seen.some((value) => value.includes('§')), false, 'the policy never sees its own output');
  // A streamed command opens before its input arrives; each snapshot that carries a summary is judged.
  const summaries = result.outputs.flatMap((output) => output.kind === 'event' && (output.event.type === 'item.started' || output.event.type === 'item.updated')
    && (output.event.payload as { itemKind: string }).itemKind === 'command_execution'
    ? [(output.event.payload as { details?: { commandSummary?: string } }).details?.commandSummary].filter((summary) => summary !== undefined) : []);
  assert.ok(summaries.length > 0);
  for (const summary of summaries) assert.match(summary, /^[^§]+§$/u);
  const deltas = result.outputs.filter((output) => output.kind === 'event' && output.event.type === 'content.delta');
  for (const delta of deltas) assert.equal(((delta as { event: { payload: { delta: string } } }).event.payload.delta.match(/§/gu) ?? []).length, 1);
});
