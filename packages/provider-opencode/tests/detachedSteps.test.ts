// ------------------------------------------------------------------------------------------------
//                detachedSteps.test.ts - A background subagent's part across parent turns, and held text at a part's end (item 4, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from '../src/node/credentials.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_detached_child_000001';
const part = (sessionID: string, id: string) => ({ sessionID, assistantMessageID: id, ordinal: 0 });
const deltas = (sessionID: string, id: string, texts: readonly string[]): OpenCodeRecordedEvent[] =>
  texts.map((delta) => ({ event: { type: 'session.text.delta', data: { ...part(sessionID, id), delta } } }));
const ended = (sessionID: string, id: string, text?: string): OpenCodeRecordedEvent =>
  ({ event: { type: 'session.text.ended', data: { ...part(sessionID, id), ...(text === undefined ? {} : { text }) } } });
const child = (type: string): OpenCodeRecordedEvent => ({ event: { type, data: { sessionID: CHILD } } });

/** Turn 1 starts a background subagent that streams `first`; the parent's execution ends. Turn 2 runs `second`. */
function acrossTurns(first: readonly string[], second: readonly OpenCodeRecordedEvent[]): readonly OpenCodeRecordedEvent[] {
  return [
    ...openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: CHILD, parentID: ROOT, title: 'Background survey' } } },
      child('session.execution.started'),
      { event: { type: 'session.text.started', data: part(CHILD, 'msg_child_answer') } },
      ...deltas(CHILD, 'msg_child_answer', first),
    ]),
    ...openCodeSyntheticTurn(second, 'msg_synthetic0002'),
  ];
}

interface Piece { readonly itemId: string; readonly reference: string; text: string; status?: string }

/** The subagent's text items in publication order, each with its provider reference, its text and its end. */
function childItems(events: readonly AgentEvent[]): readonly Piece[] {
  const pieces = new Map<string, Piece>();
  for (const event of events) {
    if (event.providerRefs?.conversationId !== CHILD) continue;
    if (event.type === 'item.started' && event.payload.itemKind === 'assistant_message') {
      pieces.set(event.payload.itemId, { itemId: event.payload.itemId, reference: String(event.providerRefs.itemId), text: '' });
    } else if (event.type === 'content.delta' && pieces.has(event.payload.itemId)) pieces.get(event.payload.itemId)!.text += event.payload.delta;
    else if (event.type === 'item.completed' && pieces.has(event.payload.itemId)) pieces.get(event.payload.itemId)!.status = event.payload.status;
  }
  return [...pieces.values()];
}

/** Every event a turn published, a turn the cut stream fails included. */
async function drain(session: AgentProviderSession, turn: ReturnType<typeof openCodeTurn>, events: AgentEvent[]): Promise<void> {
  try {
    for await (const output of session.startTurn(turn).outputs) if (output.kind === 'event') events.push(output.event);
  } catch (error) {
    if ((error as Error).name !== 'ProviderTurnUncertaintyError') throw error;
  }
}

async function twoTurns(scenario: readonly OpenCodeRecordedEvent[]): Promise<readonly Piece[]> {
  const harness = await createOpenCodeHarness({ events: [scenario] });
  try {
    const session = await harness.createSession();
    const events: AgentEvent[] = [];
    await drain(session, openCodeTurn('Start the survey', '1'), events);
    await drain(session, openCodeTurn('Carry on', '2'), events);
    return childItems(events);
  } finally {
    await harness.dispose();
  }
}

test('a background subagent\'s part continues in the next turn\'s item, linked to the first, and its text across both is OpenCode\'s once', { timeout: 60_000 }, async () => {
  // Each delta ends in a space, which begins no credential, so none is held at the boundary.
  const items = await twoTurns(acrossTurns(['Alpha ', 'beta '], [
    ...deltas(CHILD, 'msg_child_answer', ['gamma']), ended(CHILD, 'msg_child_answer', 'Alpha beta gamma'), child('session.execution.succeeded'),
  ]));
  assert.deepEqual(items.map(({ text, status }) => [text, status]), [['Alpha beta ', 'completed'], ['gamma', 'completed']]);
  assert.equal(items[1]?.reference, `${items[0]?.reference}:continuation`);
});

test('a background subagent\'s text that arrives between parent turns is published in the next turn, in order, before its later text', { timeout: 60_000 }, async () => {
  const scenario = acrossTurns(['Alpha '], [
    ...deltas(CHILD, 'msg_child_answer', ['gamma']), ended(CHILD, 'msg_child_answer', 'Alpha beta gamma'), child('session.execution.succeeded'),
  ]);
  const boundary = scenario.findIndex((entry, index) => index > 0 && entry.gate === 'prompt');
  const items = await twoTurns([...scenario.slice(0, boundary), ...deltas(CHILD, 'msg_child_answer', ['beta ']), ...scenario.slice(boundary)]);
  assert.deepEqual(items.map(({ text, status }) => [text, status]), [['Alpha ', 'completed'], ['beta gamma', 'completed']]);
});

for (const [name, value, shown] of [['a key', KEY, PLACEHOLDER], ['an ordinary value of the same length', 'o'.repeat(KEY.length), 'o'.repeat(KEY.length)]] as const) {
  test(`${name} split across the parent-turn boundary publishes once, whole or replaced, across the part's items`, { timeout: 60_000 }, async () => {
    const items = await twoTurns(acrossTurns(['Child says ', value.slice(0, 33)], [
      ...deltas(CHILD, 'msg_child_answer', [`${value.slice(33)} done`]), ended(CHILD, 'msg_child_answer', `Child says ${value} done`),
      child('session.execution.succeeded'),
    ]));
    assert.equal(items.map((item) => item.text).join(''), `Child says ${shown} done`);
    assert.equal(items.length, 2);
  });
}

test('a part carried into a turn that is cut ends there, its held tail resolved, at least half a key replaced (D56)', { timeout: 60_000 }, async () => {
  for (const [held, shown] of [[KEY.slice(0, 20), PLACEHOLDER], [KEY.slice(0, 5), KEY.slice(0, 5)]] as const) {
    const items = await twoTurns(acrossTurns(['Child says ', held], [{ dropStream: true } as never]));
    assert.deepEqual(items.map(({ text, status }) => [text, status]), [['Child says ', 'completed'], [shown, 'failed']]);
  }
});

test('a retry in a later turn ends the value of a part an earlier turn carried, and the part continues (D56)', { timeout: 60_000 }, async () => {
  const items = await twoTurns(acrossTurns(['Here is the key: ', KEY.slice(0, 30)], [
    { event: { type: 'session.retry.scheduled', data: { sessionID: CHILD, assistantMessageID: 'msg_child_answer', attempt: 1, at: 0,
      error: { type: 'provider', status: 529 } } } },
    ...deltas(CHILD, 'msg_child_answer', [' Here is the key: (regenerated)']),
    child('session.execution.succeeded'),
  ]));
  assert.equal(items.map((item) => item.text).join(''), `Here is the key: ${PLACEHOLDER} Here is the key: (regenerated)`);
});

test('the subagent\'s own execution end closes the part it carried, never as completed', { timeout: 60_000 }, async () => {
  const items = await twoTurns(acrossTurns(['Partial '], [child('session.execution.failed')]));
  assert.deepEqual(items.map(({ text, status }) => [text, status]), [['Partial ', 'completed'], ['', 'failed']]);
});

/** One root part streamed as `streamed`, then ended with `final` (or not at all), or cut. */
async function rootPart(streamed: readonly string[], end: 'cut' | Readonly<{ text?: string }>): Promise<readonly string[]> {
  const body = [{ event: { type: 'session.text.started', data: part(ROOT, 'msg_root') } }, ...deltas(ROOT, 'msg_root', streamed),
    ...(end === 'cut' ? [{ dropStream: true } as never] : [ended(ROOT, 'msg_root', end.text)])];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body)] });
  try {
    const events: AgentEvent[] = [];
    await drain(await harness.createSession(), openCodeTurn('Write'), events);
    const texts = new Map<string, string>();
    for (const event of events) if (event.type === 'content.delta') texts.set(event.payload.itemId, (texts.get(event.payload.itemId) ?? '') + event.payload.delta);
    return [...texts.values()];
  } finally {
    await harness.dispose();
  }
}

test('a held tail that meets no more of its stream is replaced from half a key on; a rewritten ended text elsewhere neither releases nor proves it (D56)', { timeout: 120_000 }, async () => {
  assert.deepEqual(await rootPart(['Note: ', KEY.slice(0, 30)], { text: 'Rewritten note.' }), [`Note: ${PLACEHOLDER}`, 'Rewritten note.']);
  assert.deepEqual(await rootPart(['Note: ', KEY.slice(0, 3)], { text: 'Rewritten note.' }), [`Note: ${KEY.slice(0, 3)}`, 'Rewritten note.']);
  assert.deepEqual(await rootPart(['Note: ', KEY.slice(0, 3)], { text: `Rewritten: ${KEY}` }), [`Note: ${KEY.slice(0, 3)}`, `Rewritten: ${PLACEHOLDER}`]);
  assert.deepEqual(await rootPart(['Use the ', 'keys'], { text: `Use the key ${KEY} now` }), ['Use the keys', `Use the key ${PLACEHOLDER} now`]);
  assert.deepEqual(await rootPart(['Note: ', KEY.slice(0, 30)], { text: `Note: ${KEY}` }), [`Note: ${PLACEHOLDER}`]);
  assert.deepEqual(await rootPart(['Note: ', KEY.slice(0, 30)], 'cut'), [`Note: ${PLACEHOLDER}`]);
  assert.deepEqual(await rootPart(['Note: ', KEY.slice(0, 3)], 'cut'), [`Note: ${KEY.slice(0, 3)}`]);
});
