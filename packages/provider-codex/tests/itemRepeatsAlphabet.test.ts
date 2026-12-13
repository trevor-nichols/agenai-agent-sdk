// ------------------------------------------------------------------------------------------------
//                itemRepeatsAlphabet.test.ts - Every sequence Codex may send for an item it already ended, against its exact publication - Dependencies: repeatAlphabet, turnStartScript, subagentTurn
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { REPEATS, repeatExpected, repeatSequences, textPublication, type Repeat } from './support/repeatAlphabet.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { at, eventsOf, playStarts, receipt } from './support/turnStartScript.js';

const TURN = 'native-repeat-alphabet';
const ITEM = 'repeated-item';

const lifecycleMessage = (threadId: string, method: 'item/started' | 'item/completed', text: string) =>
  at(threadId, TURN, method, { item: { id: ITEM, type: 'agentMessage', text } });
const message = (threadId: string, event: Repeat, position: number) => event === 'delta'
  ? at(threadId, TURN, 'item/agentMessage/delta', { itemId: ITEM, delta: `D${position}` })
  : lifecycleMessage(threadId, event.startsWith('start') ? 'item/started' : 'item/completed',
    { start_same: '', start_other: 'New', complete_same: 'Hello', complete_other: 'Done' }[event]);

async function published(sequence: readonly Repeat[]) {
  const [turn] = await playStarts([({ id, threadId }) => [
    receipt(id, TURN), turnStarted(threadId, TURN), lifecycleMessage(threadId, 'item/started', ''),
    at(threadId, TURN, 'item/agentMessage/delta', { itemId: ITEM, delta: 'Hello' }), lifecycleMessage(threadId, 'item/completed', 'Hello'),
    ...sequence.map((event, position) => message(threadId, event, position)), turnCompleted(threadId, TURN),
  ]]);
  if (turn!.error !== undefined) return { error: String(turn!.error) };
  const events = eventsOf(turn!);
  const pieces: unknown[] = [];
  const piece = (itemId: unknown) => {
    if (!pieces.includes(itemId)) pieces.push(itemId);
    return pieces.indexOf(itemId);
  };
  const output = events.flatMap((event: AgentEvent) => {
    switch (event.type) {
      case 'item.started': return [`item.started ${piece(event.payload.itemId)}`];
      case 'item.completed':
      case 'item.updated': return [`${event.type} ${piece(event.payload.itemId)} ${event.payload.status}`];
      case 'content.delta': return textPublication(piece(event.payload.itemId), event.payload.delta);
      case 'provider.diagnostic': return event.payload.code.startsWith('codex_item_repeat') ? [event.payload.code] : [];
      default: return [];
    }
  });
  const outcome = events.at(-1);
  return { output,
    turn: outcome?.type === 'turn.completed' ? outcome.payload.outcome : outcome?.type };
}

test('the repeats alphabet is written whole: every event Codex may send for an item it already ended', () => {
  assert.deepEqual(REPEATS, ['start_same', 'start_other', 'delta', 'complete_same', 'complete_other']);
  assert.equal(repeatSequences(3).length, 1 + 5 + 25 + 125);
});

test('every sequence of up to three such events publishes exactly what the rule computes, and the turn completes', { timeout: 120_000 }, async () => {
  const wrong: string[] = [];
  for (const sequence of repeatSequences(3)) {
    const actual = await published(sequence);
    const expected = { output: repeatExpected(sequence), turn: 'completed' };
    if (JSON.stringify(actual) !== JSON.stringify(expected)) wrong.push(`${sequence.join(' ') || '(none)'}: ${JSON.stringify(actual)}, the rule ${JSON.stringify(expected)}`);
  }
  assert.deepEqual({ count: wrong.length, first: wrong.slice(0, 6) }, { count: 0, first: [] });
});
