// ------------------------------------------------------------------------------------------------
//                credentialStreamMemory.test.ts - A credential split across one call's values, on its public stream (item 6, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION, runOpenCodeTurn,
  select, type OpenCodeHarness } from './support/harness.js';

/** A declared secret longer than the 1,024 characters a stream once remembered, with no repeating stretch. */
const LONG = Array.from({ length: 40 }, (_, index) => createHash('sha512').update(`long-${index}`).digest('hex')).join('').slice(0, 2_516);
/** A declared secret that begins inside the provider key's own text (`test-opencode`). */
const SHORT = 'test-opencode-x9';

const native = (type: string, data: Readonly<Record<string, unknown>>, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });

/** One finished call whose result has these text parts, each a native value of its own. */
function call(id: string, name: string, parts: readonly string[], input: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent[] {
  const ids = { id, assistantMessageID: `msg_${id}` };
  return [native('session.tool.input.started', { ...ids, name }), native('session.tool.called', { ...ids, input, executed: true }),
    native('session.tool.success', { ...ids, content: parts.map((text) => ({ type: 'text', text })), executed: true, metadata: {} })];
}

/** A fetch whose approval previews its URL on the call's stream before its result's text continues it. */
function previewed(id: string, url: string, result: string): OpenCodeRecordedEvent[] {
  const ids = { id, assistantMessageID: `msg_${id}` };
  const requestID = `per_${id}`;
  return [native('session.tool.input.started', { ...ids, name: 'webfetch' }),
    native('session.tool.called', { ...ids, input: { url, format: 'text' }, executed: false }),
    native('permission.asked', { id: requestID, action: 'webfetch', resources: ['https://example.test'], save: ['*'],
      source: { type: 'tool', messageID: ids.assistantMessageID, id }, metadata: {} }),
    native('permission.replied', { requestID, reply: 'once' }, `permission:${requestID}`),
    native('session.tool.success', { ...ids, content: [{ type: 'text', text: result }], executed: true, metadata: {} })];
}

/** An edit approval's preview diff, then the result's own diff, on the item's `file_change_output` stream. */
function diffs(id: string, preview: string, result: string): OpenCodeRecordedEvent[] {
  const ids = { id, assistantMessageID: `msg_${id}` };
  const requestID = `per_${id}`;
  return [native('session.tool.input.started', { ...ids, name: 'write' }),
    native('session.tool.called', { ...ids, input: { path: 'fresh.txt', content: 'fresh\n' }, executed: false }),
    native('permission.asked', { id: requestID, action: 'edit', resources: ['fresh.txt'], save: ['*'],
      source: { type: 'tool', messageID: ids.assistantMessageID, id }, metadata: { filepath: 'fresh.txt', diff: preview } }),
    native('permission.replied', { requestID, reply: 'once' }, `permission:${requestID}`),
    native('session.tool.success', { ...ids, content: [{ type: 'text', text: 'Created file successfully: fresh.txt' }], executed: true,
      metadata: { files: [{ file: 'fresh.txt', status: 'added', patch: result }] } })];
}

const CASES = {
  /** The released short beginning ends in `s`, where the key also starts; only the longer beginning was checked. */
  sharedFirstCharacter: call('call_shared_first', 'bash', ['key=sk-tes', `${KEY.slice(1)}\n`], { command: 'cat key' }),
  /** 1,100 characters released under D56's half, then the rest: past the 1,024 characters once remembered. */
  longDeclared: call('call_long_declared', 'read', [`L:${LONG.slice(0, 1_100)}`, `${LONG.slice(1_100)} end`], { path: 'long.txt' }),
  /** Under half in one value, past half in the next, never completed. */
  pastHalf: call('call_past_half', 'read', [`a ${KEY.slice(0, 10)}`, `${KEY.slice(10, 20)} b`], { path: 'half.txt' }),
  /** Held text under half of the key whose later start is most of another credential. */
  laterStart: call('call_later_start', 'read', ['go sk-test-opencode'], { path: 'later.txt' }),
  /** A shorter credential begun in the published value, continued by the held one. */
  shorterBegun: call('call_shorter_begun', 'read', ['run sk-test-o', 'pencode'], { path: 'shorter.txt' }),
  /** The approval's preview and the result share the call's `unknown` stream. */
  preview: previewed('call_preview_result', `https://example.test/?k=${KEY.slice(0, 10)}`, `${KEY.slice(10)} fetched`),
  /** The approval's diff and the result's diff, in two events, share the item's diff stream. */
  diffs: diffs('call_diff_events', `+key ${KEY.slice(0, 10)}`, `${KEY.slice(10)}\n`),
  /** A preview's held beginning that the result diverges from is published with the result, never lost. */
  divergingPreview: previewed('call_preview_diverging', `https://example.test/?k=${KEY.slice(0, 10)}`, 'unrelated'),
  /** A diff's held beginning that the next diff diverges from is published with it, never lost. */
  divergingDiffs: diffs('call_diff_diverging', `+key ${KEY.slice(0, 10)}`, 'other\n'),
} as const;

let harness: OpenCodeHarness;
let events: readonly AgentEvent[];

before(async () => {
  harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(Object.values(CASES).flat())] },
    { options: { extraSecretValues: [LONG, SHORT] } });
  events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => select(request, 'once'));
});

after(async () => harness?.dispose());

const text = (id: string, streamKind?: string) => events.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.itemId === id
  && (streamKind === undefined || event.payload.streamKind === streamKind) ? [event.payload.delta] : []).join('');

test('a key whose first character ends one result part and whose rest starts the next is replaced whole', () => {
  assert.equal(text('call_shared_first'), 'key=sk-te[REDACTED]\n');
});

test('a 2,516-character declared secret whose first 1,100 characters end one part is held and replaced whole when the next completes it', () => {
  assert.equal(text('call_long_declared'), 'L:[REDACTED] end');
});

test('a run of the key\'s beginning across two parts that then diverges is ordinary, whatever its length', () => {
  assert.equal(text('call_past_half'), `a ${KEY.slice(0, 20)} b`);
});

test('settlement replaces a held fragment from its earliest start that is half of a credential', () => {
  assert.equal(text('call_later_start'), 'go sk-[REDACTED]');
});

test('a shorter credential begun in one part and still pending when the stream settles is replaced from its start', () => {
  assert.equal(text('call_shorter_begun'), 'run sk-[REDACTED]');
});

test('an approval preview and the result text on the same stream share its memory', () => {
  assert.equal(text('call_preview_result'), 'https://example.test/?k=[REDACTED] fetched');
});

test('an approval\'s diff and the result\'s diff in a later event share the item\'s diff stream', () => {
  assert.equal(text('call_diff_events', 'file_change_output'), '+key [REDACTED]\n');
});

test('a held beginning the next value on the same stream diverges from is published, never lost', () => {
  assert.equal(text('call_preview_diverging'), `https://example.test/?k=${KEY.slice(0, 10)}unrelated`);
  assert.equal(text('call_diff_diverging', 'file_change_output'), `+key ${KEY.slice(0, 10)}other\n`);
});
