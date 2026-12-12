// ------------------------------------------------------------------------------------------------
//                repeatedEvents.test.ts - Review 43 A (item 4): only an identical repeat under its ID is a replay; a repeated start opens a piece
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const event = (type: string, data: Readonly<Record<string, unknown>>, id?: string) => ({ event: { type, data, ...(id ? { id } : {}) } });
const text = (events: readonly AgentEvent[]) => ofType(events, 'content.delta').filter(({ payload }) => payload.streamKind === 'assistant_text')
  .map(({ payload }) => payload.delta).join('');

async function turnOf(body: readonly Readonly<{ event: Readonly<Record<string, unknown>> }>[]) {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body as never)] });
  try {
    return await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Observe'));
  } finally {
    await harness.dispose();
  }
}

test('an event reusing a native ID with other content is new; the identical one is a replay, taken once', async () => {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_reused_id', ordinal: 0 };
  const events = await turnOf([event('session.text.started', data), event('session.text.delta', { ...data, delta: 'one ' }, 'evt_reused'),
    event('session.text.delta', { ...data, delta: 'one ' }, 'evt_reused'), event('session.text.delta', { ...data, delta: 'two' }, 'evt_reused'),
    event('session.text.ended', data)]);
  assert.equal(text(events), 'one two');
});

test('a start replayed under its native ID is taken once; a repeated start under another opens a separate piece', async () => {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_repeated_start', ordinal: 0 };
  const events = await turnOf([event('session.text.started', data, 'evt_start'), event('session.text.delta', { ...data, delta: 'fir' }),
    event('session.text.started', data, 'evt_start'), event('session.text.delta', { ...data, delta: 'st' }),
    event('session.text.ended', { ...data, text: 'first' }, 'evt_end'), event('session.text.ended', { ...data, text: 'first' }, 'evt_end'),
    event('session.text.started', data, 'evt_again'), event('session.text.delta', { ...data, delta: 'second' }), event('session.text.ended', { ...data, text: 'second' })]);
  const items = ofType(events, 'item.completed').filter(({ payload }) => payload.itemKind === 'assistant_message');
  assert.deepEqual({ text: text(events), pieces: items.length, distinct: new Set(items.map(({ payload }) => payload.itemId)).size },
    { text: 'firstsecond', pieces: 2, distinct: 2 });
});

test('output after a part ended publishes once, as a separate piece, after an identical start with or without its ID; an identical resend publishes nothing twice', async () => {
  const data = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_after_end', ordinal: 0 };
  const first = [event('session.text.started', data, 'evt_s1'), event('session.text.delta', { ...data, delta: 'first' }, 'evt_d1'),
    event('session.text.ended', { ...data, text: 'first' }, 'evt_e1')];
  // Replayed under its ID, the start leaves the part ended, and the output continues it: OpenCode ends the part whole.
  // Without one, it opens a piece of its own text.
  for (const [start, whole] of [[event('session.text.started', data, 'evt_s1'), 'first more'], [event('session.text.started', data), ' more']] as const) {
    const later = [event('session.text.delta', { ...data, delta: ' more' }, 'evt_d2'), event('session.text.ended', { ...data, text: whole }, 'evt_e2')];
    const events = await turnOf([...first, start, ...later, event('session.text.ended', { ...data, text: whole }), ...first, ...later]);
    const pieces = new Map<string, string>();
    for (const { payload } of ofType(events, 'content.delta')) pieces.set(payload.itemId, (pieces.get(payload.itemId) ?? '') + payload.delta);
    assert.deepEqual({ text: text(events), pieces: [...pieces.values()] }, { text: 'first more', pieces: ['first', ' more'] }, whole);
  }
});
