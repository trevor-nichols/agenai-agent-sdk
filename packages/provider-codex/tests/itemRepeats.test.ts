// ------------------------------------------------------------------------------------------------
//                itemRepeats.test.ts - A lifecycle notification for an item the turn already ended never fails the turn - Dependencies: turnStartScript, subagentTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { at, eventsOf, playStarts, receipt } from './support/turnStartScript.js';

const TURN = 'native-item-repeats';
const ITEM = 'repeated-message';

const message = (threadId: string, method: 'item/started' | 'item/completed', text: string) =>
  at(threadId, TURN, method, { item: { id: ITEM, type: 'agentMessage', text } });

async function play(messages: (threadId: string) => CodexAppServerInboundMessage[]): Promise<AgentEvent[]> {
  const [turn] = await playStarts([({ id, threadId }) => [
    receipt(id, TURN), turnStarted(threadId, TURN), ...messages(threadId), turnCompleted(threadId, TURN),
  ]]);
  assert.equal(turn!.error, undefined);
  const events = eventsOf(turn!);
  const last = events.at(-1);
  assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
  return events;
}

/** Each lifecycle event: its type, its protocol item and the native item it cites. */
const lifecycle = (events: readonly AgentEvent[]) => events.flatMap((event) =>
  event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed'
    ? [[event.type, event.payload.itemId, event.providerRefs?.itemId]] : []);
const repeats = (events: readonly AgentEvent[]) => events.flatMap((event) =>
  event.type === 'provider.diagnostic' && event.payload.code.startsWith('codex_item_repeat') ? [event.payload.code] : []);
const text = (events: readonly AgentEvent[], itemId: unknown) => events.flatMap((event) =>
  event.type === 'content.delta' && event.payload.itemId === itemId ? [event.payload.delta] : []).join('');

test("an identical repeat of an ended item's completion is dropped, and a repeated start, identical or not, opens a piece of its own", async () => {
  const events = await play((threadId) => [
    message(threadId, 'item/started', ''),
    at(threadId, TURN, 'item/agentMessage/delta', { itemId: ITEM, delta: 'Hello' }),
    message(threadId, 'item/completed', 'Hello'),
    message(threadId, 'item/completed', 'Hello'),
    message(threadId, 'item/started', ''),
  ]);
  const pieces = [...new Set(lifecycle(events).map(([, itemId]) => itemId))];
  assert.deepEqual(lifecycle(events).map(([kind, itemId, native]) => [kind, pieces.indexOf(itemId), native]),
    [['item.started', 0, ITEM], ['item.completed', 0, ITEM], ['item.started', 1, ITEM], ['item.completed', 1, ITEM]]);
  assert.equal(text(events, pieces[0]), 'Hello');
  // Codex never completed the second piece: the turn's end settles it, never as completed.
  const settled = events.findLast((event) => event.type === 'item.completed' && event.payload.itemId === pieces[1]);
  assert.notEqual(settled?.type === 'item.completed' ? settled.payload.status : undefined, 'completed');
  assert.deepEqual(repeats(events), ['codex_item_repeat_dropped', 'codex_item_repeat_published_separately']);
});

test('a differing snapshot of an ended item is published whole as an item of its own, citing the native one, and repeats of it are dropped', async () => {
  const events = await play((threadId) => [
    message(threadId, 'item/started', ''),
    at(threadId, TURN, 'item/agentMessage/delta', { itemId: ITEM, delta: 'Hello' }),
    message(threadId, 'item/completed', 'Hello'),
    message(threadId, 'item/completed', 'Hello again'),
    message(threadId, 'item/completed', 'Hello again'),
    message(threadId, 'item/completed', 'Hello'),
  ]);
  const [started, completed, separate] = lifecycle(events);
  assert.deepEqual(lifecycle(events), [
    ['item.started', started![1], ITEM], ['item.completed', started![1], ITEM], ['item.completed', separate![1], ITEM],
  ]);
  assert.equal(completed![1], started![1]);
  assert.notEqual(separate![1], started![1]);
  assert.deepEqual([text(events, started![1]), text(events, separate![1])], ['Hello', 'Hello again']);
  assert.deepEqual(repeats(events), ['codex_item_repeat_published_separately', 'codex_item_repeat_dropped', 'codex_item_repeat_dropped']);
});

test('a second start with the open native ID updates the original item', async () => {
  const events = await play((thread) => [
    message(thread, 'item/started', ''), message(thread, 'item/started', 'Y'), message(thread, 'item/completed', 'Y'),
  ]);
  const starts = events.flatMap((event) => event.type === 'item.started' ? [event.payload.itemId] : []);
  assert.equal(starts.length, 1);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.updated' ? [event.payload.itemId] : []), starts);
});
