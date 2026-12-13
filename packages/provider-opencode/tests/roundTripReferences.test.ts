// ------------------------------------------------------------------------------------------------
//                roundTripReferences.test.ts - What the application hands back is never withheld, and no refusal follows a turn's end (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { OPENCODE_RECORDINGS } from '../src/testing/index.js';
import { drive } from './support/drives.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeSyntheticTurn,
  openCodeTurn } from './support/harness.js';

const ANCHOR = 'msg_test_value_0001';
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: ANCHOR, ordinal: 0 };
const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: ANCHOR, id: 'call_test_value_0001' };
const body = [
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: 'Read it.' } } },
  { event: { type: 'session.text.ended', data: { ...message, text: 'Read it.' } } },
  { event: { type: 'session.tool.input.started', data: { ...call, name: 'read' } } },
  { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'done' }], metadata: {} } } },
];

async function turnWith(extraSecretValues: readonly string[]): Promise<readonly AgentEvent[]> {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body, ANCHOR)] }, { options: { extraSecretValues } });
  try {
    return (await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Read', '1'))).events;
  } finally {
    await harness.dispose();
  }
}

const withheld = (events: readonly AgentEvent[]) => events.flatMap((event, index) => (event.type === 'runtime.warning'
  && event.payload.code === 'opencode_identifier_withheld' ? [{ index, fields: event.payload.context?.operation }] : []));

test('the application\'s own turn id as a protected value fails no recording: every turn ends with it as its reference', { timeout: 300_000 }, async () => {
  for (const name of OPENCODE_RECORDINGS) {
    const harness = await createOpenCodeHarness({ events: [name] }, { options: { extraSecretValues: ['1'] } });
    try {
      const { record } = await drive(name, (selections) => harness.createSession(openCodeSelectedConfiguration(selections)));
      const events = record.outputs.flatMap((output) => (output.kind === 'event' ? [output.event] : []));
      const ends = events.filter((event) => event.type === 'turn.completed');
      assert.ok(ends.length > 0 || record.results.length > 0, name);
      assert.deepEqual(ends.filter((event) => String(event.providerRefs?.turnId) !== String(event.turnId)), [], `${name}: a turn's end without its own turn id`);
      assert.deepEqual(withheld(events), [], `${name}: a reference the application supplied was withheld`);
    } finally {
      await harness.dispose();
    }
  }
});

test('a protected session id and history anchor stay on the turn\'s end, which nothing follows', { timeout: 30_000 }, async () => {
  const events = await turnWith([ANCHOR, OPENCODE_TEST_SESSION]);
  const end = events.at(-1);
  assert.ok(end?.type === 'turn.completed' && end.payload.outcome === 'completed');
  assert.equal(end.providerRefs?.conversationId, OPENCODE_TEST_SESSION);
  assert.equal(end.providerRefs?.historyAnchor, ANCHOR);
  assert.deepEqual(withheld(events), []);
});

test('a protected call id is left out of its item\'s events, each followed by the content-free refusal, and the turn still ends', { timeout: 30_000 }, async () => {
  const events = await turnWith([call.id]);
  assert.equal(events.at(-1)?.type, 'turn.completed');
  const items = events.flatMap((event, index) => (event.type.startsWith('item.') && event.type !== 'item.updated'
    && 'itemKind' in event.payload && event.payload.itemKind === 'dynamic_tool_call' ? [index] : []));
  assert.ok(items.length >= 2);
  assert.ok(items.every((index) => events[index]!.providerRefs?.itemId === undefined));
  assert.deepEqual(withheld(events).filter(({ index }) => items.includes(index - 1)).map(({ fields }) => fields), items.map(() => 'itemId'));
  assert.ok(!JSON.stringify(events).includes(call.id));
});
