// ------------------------------------------------------------------------------------------------
//                credentialStreamDriver.test.ts - Every public stream through the driver against D56's oracle (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { publicTexts } from './support/differential.js';
import { oracle } from './support/d56Oracle.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION, runOpenCodeTurn,
  select, type OpenCodeHarness } from './support/harness.js';

const native = (type: string, data: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent =>
  ({ event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });

/** One case: its events, and the stream text each item it opens must publish, in order (a read's by its call id). */
interface Case { readonly events: readonly OpenCodeRecordedEvent[]; readonly expected: readonly string[]; readonly call?: string }

/** A text part streamed as two deltas split at `at`, with OpenCode's ended text: none, or one extending or rewriting it. */
function part(id: string, streamed: string, at: number, ended?: string): Case {
  const data = { assistantMessageID: id, ordinal: 0 };
  const extending = ended === undefined || ended.startsWith(streamed);
  const events = [native('session.text.started', data), native('session.text.delta', { ...data, delta: streamed.slice(0, at) }),
    native('session.text.delta', { ...data, delta: streamed.slice(at) }), ...(ended === undefined ? [] : [native('session.text.ended', { ...data, text: ended })])];
  // A rewritten part settles where its deltas ended, its ended text (an item of its own) adding replacements, never removing one.
  const expected = extending ? [oracle([ended ?? streamed], [KEY])] : [oracle([streamed], [KEY], ended), oracle([ended!], [KEY])];
  return { events, expected };
}

/** A read whose result has these text parts, each a native value of the call's `unknown` stream. */
function read(id: string, parts: readonly string[]): Case {
  const ids = { id, assistantMessageID: `msg_${id}` };
  return { events: [native('session.tool.input.started', { ...ids, name: 'read' }), native('session.tool.called', { ...ids, input: { path: 'notes.txt' }, executed: true }),
    native('session.tool.success', { ...ids, content: parts.map((text) => ({ type: 'text', text })), executed: true, metadata: {} })],
  expected: [oracle(parts, [KEY])], call: id };
}

const FINALS = {
  none: (streamed: string) => [streamed, undefined],
  extending: (streamed: string) => [streamed, `${streamed} more`],
  inside: () => [`x ${KEY.slice(0, 10)}`, `x ${KEY.slice(0, 31)}`],
  completing: () => [`x ${KEY.slice(0, 10)}`, `x ${KEY} y`],
  diverging: () => [`x ${KEY.slice(0, 12)}`, `Other ${KEY} z`],
} as const satisfies Readonly<Record<string, (streamed: string) => readonly [string, string | undefined]>>;
const TEXTS = [`use ${KEY} now`, `key ${KEY.slice(0, 20)}`, `key ${KEY.slice(0, 10)}`, `${KEY.slice(0, 20)}x tail`];

/**
 * OpenCode retries the model call within the same message: the failed attempt's part, cut 30 characters into the key,
 * ends its native value at the retry, though the retry's regenerated text streams to the same part (D56).
 */
function retried(): Case {
  const data = { assistantMessageID: 'msg_retried', ordinal: 0 };
  return { events: [native('session.text.started', data), native('session.text.delta', { ...data, delta: `Here is the key: ${KEY.slice(0, 30)}` }),
    native('session.retry.scheduled', { assistantMessageID: 'msg_retried', attempt: 1, at: Date.now(), error: { type: 'provider', status: 529 } }),
    native('session.text.delta', { ...data, delta: 'Here is the key: (retried)' })],
  expected: [`${oracle([`Here is the key: ${KEY.slice(0, 30)}`], [KEY])}Here is the key: (retried)`] };
}

/** Native values published only as fields, each ending in more than half the key: no stream carries them. */
function fields(): Case[] {
  const tool = (id: string, name: string, input: Readonly<Record<string, unknown>>, permission?: readonly string[]) => {
    const ids = { id, assistantMessageID: `msg_${id}` };
    return [native('session.tool.input.started', { ...ids, name }), native('session.tool.called', { ...ids, input, executed: true }),
      ...(permission ? [native('permission.asked', { id: `per_${id}`, action: name, resources: permission, save: ['*'],
        source: { type: 'tool', messageID: ids.assistantMessageID, id }, metadata: {} }),
      { gate: `permission:per_${id}`, event: { type: 'permission.replied', data: { sessionID: OPENCODE_TEST_SESSION, requestID: `per_${id}`, reply: 'once' } } }] : []),
      native('session.tool.success', { ...ids, content: [], executed: true, metadata: {} })];
  };
  return [
    { events: tool('call_field_curl', 'bash', { command: `curl -H ${KEY.slice(0, 31)}` }), expected: [] },
    { events: tool('call_field_name', `plugin_${KEY.slice(0, 20)}`, { path: 'x' }), expected: [] },
    { events: tool('call_field_scope', 'read', { path: 'notes.txt' }, [`/data/${KEY.slice(0, 20)}`]), expected: [] },
    { events: [{ event: { type: 'tui.toast.show', data: { variant: 'warning', title: 'Upstream', message: `failed ${KEY.slice(0, 20)}` } } }], expected: [] },
  ];
}

function cases(): Case[] {
  // The second delta's first 4,000-character chunk ends 21 characters into a run of the key that diverges after 25: ordinary text.
  const found: Case[] = [...fields(), part('msg_chunked', `${'x'.repeat(3_980)}${KEY.slice(0, 25)}Z tail`, 1),
    // OpenCode's continuation of a cut response: a new message that begins with the key's last 20 characters (rule (4)).
    part('msg_continued_cut', `x ${KEY.slice(0, 14)}`, 3), part('msg_continued_rest', `${KEY.slice(14)} more`, 5), retried()];
  for (const [kind, final] of Object.entries(FINALS)) {
    for (const [index, text] of (kind === 'none' || kind === 'extending' ? TEXTS : [TEXTS[0]!]).entries()) {
      const [streamed, ended] = final(text);
      for (let at = 1; at < streamed.length; at += 1) found.push(part(`msg_${kind}_${index}_${at}`, streamed, at, ended));
    }
  }
  for (const [index, text] of [`r ${KEY} s`, `r ${KEY.slice(0, 20)}`, `r ${KEY.slice(0, 20)}x`].entries()) {
    found.push(read(`call_one_${index}`, [text]));
    for (let first = 1; first < text.length; first += 1) {
      found.push(read(`call_two_${index}_${first}`, [text.slice(0, first), text.slice(first)]));
      for (let second = first + 4; second < text.length; second += 4) {
        found.push(read(`call_three_${index}_${first}_${second}`, [text.slice(0, first), text.slice(first, second), text.slice(second)]));
      }
    }
  }
  return found;
}

const CASES = cases();
let harness: OpenCodeHarness;
let events: readonly AgentEvent[];

before(async () => {
  harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(CASES.flatMap(({ events: body }) => body))] });
  events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => select(request, 'once'));
});

after(async () => harness?.dispose());

/** Each item's stream text, by its id, and the assistant messages' item ids in the order they began. */
function streams(turn: readonly AgentEvent[]) {
  const texts = new Map<string, string>();
  const messages: string[] = [];
  const calls = new Map<string, string>();
  for (const event of turn) {
    if (event.type === 'item.started' && event.payload.itemKind === 'assistant_message') messages.push(event.payload.itemId);
    if (event.type === 'item.started' && event.providerRefs?.itemId) calls.set(String(event.providerRefs.itemId), event.payload.itemId);
    if (event.type === 'content.delta') texts.set(event.payload.itemId, (texts.get(event.payload.itemId) ?? '') + event.payload.delta);
  }
  return { text: (itemId: string | undefined) => (itemId === undefined ? undefined : texts.get(itemId) ?? ''), messages, calls };
}

test('every part and tool result, split at every point and in one to three values, with every kind of ended text, publishes the oracle\'s text', () => {
  const { text, messages, calls } = streams(events);
  const parts = CASES.filter((entry) => entry.call === undefined).flatMap((entry) => entry.expected);
  const reads = CASES.flatMap((entry) => (entry.call === undefined ? [] : [[entry.call, entry.expected[0]!] as const]));
  assert.ok(parts.length + reads.length > 550, `${parts.length + reads.length} items`);
  assert.equal(messages.length, parts.length);
  const differing = [...parts.map((expected, index) => [`message ${index}`, text(messages[index]), expected] as const),
    ...reads.map(([call, expected]) => [call, text(calls.get(call)), expected] as const)].filter(([, published, expected]) => published !== expected);
  assert.deepEqual(differing, []);
});

test('no other public field carries half the key from any of its characters: titles, summaries, request text and notices included', () => {
  const texts = publicTexts(events.filter((event) => event.type !== 'content.delta'));
  const half = Math.ceil(KEY.length / 2);
  for (let start = 0; start + half <= KEY.length; start += 1) {
    assert.ok(!texts.some((text) => text.includes(KEY.slice(start, start + half))), `${KEY.slice(start, start + half)} appears in a field`);
  }
});

/** A stream cut after each event of a part: what the turn published for it, against the oracle of what had arrived. */
test('a stream cut after every event of a part publishes the oracle\'s text of what arrived', { timeout: 120_000 }, async () => {
  const text = `key ${KEY.slice(0, 20)} and ${KEY}`;
  const shapes = [part('msg_cut_short', text, 12), part('msg_cut_long', text, 24)];
  const received = [[[], [text.slice(0, 12)]], [[], [text.slice(0, 24)]]] as const;
  for (const [index, shape] of shapes.entries()) {
    for (let cut = 1; cut < shape.events.length; cut += 1) {
      const cutHarness = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn([]).slice(0, -1), ...shape.events.slice(0, cut), { pauseMs: 300 },
        { dropStream: true }] as never] });
      try {
        const session = await cutHarness.createSession();
        let text = '';
        try {
          for await (const output of session.startTurn(openCodeTurn('Work')).outputs) {
            if (output.kind === 'event' && output.event.type === 'content.delta' && output.event.payload.streamKind === 'assistant_text') text += output.event.payload.delta;
          }
        } catch { /* the dropped stream leaves the turn's outcome uncertain */ }
        assert.equal(text, oracle([...received[index]![cut - 1]!], [KEY]), `part ${index} cut after event ${cut}`);
      } finally {
        await cutHarness.dispose();
      }
    }
  }
});
