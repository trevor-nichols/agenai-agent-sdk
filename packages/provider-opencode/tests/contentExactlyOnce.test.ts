// ------------------------------------------------------------------------------------------------
//                contentExactlyOnce.test.ts - Streamed text and OpenCode's ended text publish each character once, in order (item 10)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from '../src/node/credentials.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_exactly_once_child01';
const KEY = 'sk-test-exactly-once-000000000-fake';
const TEXT = `Start ${KEY} middle é🙂 end.`;
type Kind = 'text' | 'reasoning';

/** Every boundary between two characters of `text`, its ends included. */
const boundaries = (text: string) => [0, ...[...text].map((_, index, characters) => characters.slice(0, index + 1).join('').length)];

/** One part per split point: OpenCode streams the text up to it in two deltas, then ends the part with all of it. */
function parts(sessionID: string, kind: Kind): readonly OpenCodeRecordedEvent[] {
  const points = boundaries(TEXT);
  return points.flatMap((split, index) => {
    const data = { sessionID, assistantMessageID: `msg_split_${String(index).padStart(3, '0')}`, ordinal: 0 };
    const half = points[Math.floor(index / 2)]!;
    return [
      { event: { type: `session.${kind}.started`, data } },
      ...[TEXT.slice(0, half), TEXT.slice(half, split)].filter(Boolean).map((delta) => ({ event: { type: `session.${kind}.delta`, data: { ...data, delta } } })),
      { event: { type: `session.${kind}.ended`, data: { ...data, text: TEXT } } },
    ];
  });
}

function turn(sessionID: string, body: readonly OpenCodeRecordedEvent[]): readonly OpenCodeRecordedEvent[] {
  if (sessionID === ROOT) return openCodeSyntheticTurn(body);
  return openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID, parentID: ROOT, title: 'Write it out' } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    ...body,
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
  ]);
}

/** Each item's published text, joined in the order it streamed. */
function published(outputs: readonly AgentProviderOutput[]): readonly string[] {
  const texts = new Map<string, string>();
  for (const output of outputs) {
    if (output.kind !== 'event' || output.event.type !== 'content.delta') continue;
    texts.set(output.event.payload.itemId, (texts.get(output.event.payload.itemId) ?? '') + output.event.payload.delta);
  }
  return [...texts.values()];
}

for (const [route, sessionID, kind] of [['the turn\'s text', ROOT, 'text'], ['the turn\'s reasoning', ROOT, 'reasoning'],
  ['a subagent\'s text', CHILD, 'text'], ['a subagent\'s reasoning', CHILD, 'reasoning']] as const) {
  for (const credential of [false, true]) {
    test(`${route}: at every split between OpenCode's deltas and its ended text, each character publishes once, in order${credential
      ? ', a credential across the split replaced whole' : ''}`, { timeout: 60_000 }, async () => {
      const harness = await createOpenCodeHarness({ events: [turn(sessionID, parts(sessionID, kind))], ...(credential ? { credentialValue: KEY } : {}) },
        credential ? { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } } } : {});
      try {
        const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Write it out'));
        const expected = credential ? TEXT.replace(KEY, PLACEHOLDER) : TEXT;
        assert.deepEqual(published(outputs), boundaries(TEXT).map(() => expected));
      } finally {
        await harness.dispose();
      }
    });
  }
}

for (const [route, sessionID, kind] of [['the turn\'s text', ROOT, 'text'], ['the turn\'s reasoning', ROOT, 'reasoning'],
  ['a subagent\'s text', CHILD, 'text'], ['a subagent\'s reasoning', CHILD, 'reasoning']] as const) {
  test(`${route}: an ended text that does not extend what streamed keeps the stream and is published whole as the next item`, { timeout: 60_000 },
    async () => {
      const data = { sessionID, assistantMessageID: 'msg_rewritten', ordinal: 0 };
      const harness = await createOpenCodeHarness({ events: [turn(sessionID, [
        { event: { type: `session.${kind}.started`, data } },
        ...['Hello wor', 'ld'].map((delta) => ({ event: { type: `session.${kind}.delta`, data: { ...data, delta } } })),
        { event: { type: `session.${kind}.ended`, data: { ...data, text: 'Hello, world.' } } },
      ])] });
      try {
        const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Write it out'));
        const texts = new Map<string, string>();
        for (const event of events) if (event.type === 'content.delta') texts.set(event.payload.itemId, (texts.get(event.payload.itemId) ?? '') + event.payload.delta);
        const ends = events.flatMap((event) => (event.type === 'item.completed' && texts.has(event.payload.itemId)
          ? [[event.payload.title, texts.get(event.payload.itemId)]] : []));
        const title = kind === 'text' ? 'Assistant response' : 'Reasoning summary';
        assert.deepEqual(ends, [[title, 'Hello world'], [`${title}, as OpenCode ended it`, 'Hello, world.']]);
      } finally {
        await harness.dispose();
      }
    });
}

test('a rewrite published as its own item is its own native value: a run at its start that is most of a credential\'s end is replaced (D56 rule 4)',
  { timeout: 60_000 }, async () => {
    const data = { sessionID: ROOT, assistantMessageID: 'msg_rewrite_suffix', ordinal: 0 };
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'session.text.started', data } },
      { event: { type: 'session.text.delta', data: { ...data, delta: 'Draft: no key here' } } },
      { event: { type: 'session.text.ended', data: { ...data, text: `${KEY.slice(1)} is what the log printed` } } },
    ])], credentialValue: KEY }, { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: KEY } } } });
    try {
      const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Write it out'));
      assert.deepEqual(published(outputs), ['Draft: no key here', `${PLACEHOLDER} is what the log printed`]);
    } finally {
      await harness.dispose();
    }
  });

test('a part longer than the text kept of it: an ended text its deltas carry whole publishes nothing more, one past them only the rest, '
  + 'and one that differs at its start is a rewrite, published whole', { timeout: 60_000 }, async () => {
  const long = `${'Long line of OpenCode output. '.repeat(250)}End.`;
  const part = (id: string) => ({ sessionID: ROOT, assistantMessageID: id, ordinal: 0 });
  const stream = (id: string, deltas: readonly string[], ended: string): readonly OpenCodeRecordedEvent[] => [
    { event: { type: 'session.text.started', data: part(id) } },
    ...deltas.map((delta) => ({ event: { type: 'session.text.delta', data: { ...part(id), delta } } })),
    { event: { type: 'session.text.ended', data: { ...part(id), text: ended } } },
  ];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...stream('msg_long_trailing', [long.slice(0, 3_000), long.slice(3_000), '\n\n'], long),
    ...stream('msg_long_short', [long.slice(0, 5_000)], long),
    ...stream('msg_long_rewritten', [long], `l${long.slice(1)}`),
  ])] });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Write it out'));
    assert.deepEqual(published(outputs), [`${long}\n\n`, long, long, `l${long.slice(1)}`]);
  } finally {
    await harness.dispose();
  }
});

test('a character OpenCode splits across deltas publishes whole, and a NUL or an unpaired surrogate, which the protocol carries, is published as written', { timeout: 60_000 }, async () => {
  const part = (id: string) => ({ sessionID: ROOT, assistantMessageID: id, ordinal: 0 });
  const stream = (id: string, deltas: readonly string[], ended?: string): readonly OpenCodeRecordedEvent[] => [
    { event: { type: 'session.text.started', data: part(id) } },
    ...deltas.map((delta) => ({ event: { type: 'session.text.delta', data: { ...part(id), delta } } })),
    ...(ended === undefined ? [] : [{ event: { type: 'session.text.ended', data: { ...part(id), text: ended } } }]),
  ];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...stream('msg_split_pair', ['Smile 🙂'.slice(0, -1), '🙂'.slice(-1), ' done']),
    ...stream('msg_split_pair_ended', ['Smile 🙂'.slice(0, -1)], 'Smile 🙂 done'),
    ...stream('msg_nul', ['one ', 'tw\0o', ' three'], 'one tw\0o three'),
    ...stream('msg_unpaired', ['one ', 'x\uDC00y', ' three'], 'one xy three'),
  ])] });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Write it out'));
    // OpenCode's ended text without the unpaired surrogate does not extend what streamed, so it is published whole after it.
    assert.deepEqual(published(outputs), ['Smile 🙂 done', 'Smile 🙂 done', 'one tw\0o three', 'one x\uDC00y three', 'one xy three']);
  } finally {
    await harness.dispose();
  }
});
