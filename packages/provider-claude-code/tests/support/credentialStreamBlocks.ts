// ------------------------------------------------------------------------------------------------
//                credentialStreamBlocks.ts - Recordings and readers for the public streams against the D56 oracle (checklist 6)
// ------------------------------------------------------------------------------------------------
// A content block whose key arrives split across stream deltas, with Claude's final copy or a crash; two blocks; a reply
// cut at max_tokens and its continuations; a retried request; and each item's text and summary as the application sees
// them (tests/credentialStream*.test.ts).

import assert from 'node:assert/strict';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { expectedStream, expectedValue, type NativeValue } from './credentialOracle.js';
import { approve, openTestInstance, openTestSession, runTestTurn } from './harness.js';
import { editedRecording, type RecordedEvent } from './recordings.js';
import { CREDENTIAL } from './routes.js';

/** Inside the key from its 14th character: a key prefix under half the key can hold over half of it. */
export const NESTED = 'FAKE-PLANTED';
export const VALUES = [CREDENTIAL, NESTED];
export const OPTIONS: Partial<ClaudeCodeProviderOptions> = { credentials: { apiKey: CREDENTIAL }, extraSecretValues: [NESTED] };

export async function turnEvents(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture) {
  const { instance, directory } = await openTestInstance(t, [fixture], OPTIONS);
  const { session } = await openTestSession(instance, directory);
  const { events } = await runTestTurn(session as never, 'Go.', approve('allow-once'), 'turn-1');
  await session.close({ reason: 'shutdown' });
  return events;
}

/** Each text item's joined stream text and summary, in the order the items started. */
export function items(events: readonly AgentEvent[], itemKind = 'assistant_message') {
  const found = new Map<string, { text: string; summary?: string }>();
  for (const event of events) {
    const payload = event.payload as { itemId?: string; itemKind?: string; delta?: string; summary?: string };
    if (event.type === 'item.started' && payload.itemKind === itemKind && !payload.itemId!.endsWith(':final')) found.set(payload.itemId!, { text: '' });
    const entry = payload.itemId ? found.get(payload.itemId) : undefined;
    if (entry && event.type === 'content.delta') entry.text += payload.delta;
    if (entry && event.type === 'item.completed' && typeof payload.summary === 'string') entry.summary = payload.summary;
  }
  return [...found.values()];
}

export const copy = (event: RecordedEvent, serial: string, edit: (message: Record<string, any>) => void) => {
  const message = structuredClone(event.message);
  edit(message);
  message.uuid = `00000000-0000-4000-8000-0000000d${serial.padStart(4, '0')}`;
  return { ...event, message };
};

/** structured-output's first block as `deltas`, then Claude's frame (if any) and stop, or a crash right after the deltas. */
export function block(deltas: readonly string[], frame: string | undefined, crash = false): ClaudeCodeSdkFixture {
  return editedRecording('structured-output', (events) => {
    const streamed = deltas.map((text, index) => copy(events[11]!, `1${index}`, (message) => { message.event.delta.text = text; }));
    if (crash) return [...events.slice(0, 11), ...streamed, { kind: 'error', name: 'Error', message: 'Claude Code process terminated by signal SIGKILL' }];
    const framed = frame === undefined ? [] : [copy(events[14]!, '2', (message) => { message.message.content = [{ type: 'text', text: frame }]; })];
    return [...events.slice(0, 11), ...streamed, ...framed, ...events.slice(15)];
  });
}

/** The block's expected text and summary: deltas and a copy that agrees with them are one stream; a diverging copy is its own value. */
export function expectedBlock(deltas: readonly string[], frame: string | undefined) {
  const streamed = deltas.join('');
  const agrees = frame !== undefined && (frame.startsWith(streamed) || streamed.startsWith(frame));
  const values: NativeValue[] = [{ start: 0, text: streamed }, ...(agrees ? [{ start: 0, text: frame }] : [])];
  const native = agrees && frame.length > streamed.length ? frame : streamed;
  return { text: expectedStream(VALUES, native, values), summary: frame !== undefined && !agrees ? expectedValue(VALUES, frame) : undefined };
}

/** structured-output's first message as two text blocks, each streamed, framed by Claude and stopped. */
export function twoBlocks(first: string, second: string): ClaudeCodeSdkFixture {
  return editedRecording('structured-output', (events) => {
    const one = (index: number, text: string, serial: number) => [
      copy(events[10]!, `${serial}1`, (message) => { message.event.index = index; }),
      copy(events[11]!, `${serial}2`, (message) => { message.event.index = index; message.event.delta.text = text; }),
      copy(events[14]!, `${serial}3`, (message) => { message.message.content = [{ type: 'text', text }]; }),
      copy(events[15]!, `${serial}4`, (message) => { message.event.index = index; }),
    ];
    return [...events.slice(0, 10), ...one(0, first, 3), ...one(1, second, 4), ...events.slice(16)];
  });
}

/** Neither side of a split shows half the key or more: the first value's end (rule 3) or the second's start (rule 4) is replaced. */
export function splitCovered(texts: readonly (string | undefined)[], at: number): void {
  const [first, second] = texts;
  assert.ok(first?.endsWith(`Key: ${CREDENTIAL.slice(0, at)}`) === false || at * 2 < CREDENTIAL.length, `split at ${at}: ${first}`);
  assert.ok(second?.startsWith(CREDENTIAL.slice(at)) === false || (CREDENTIAL.length - at) * 2 < CREDENTIAL.length, `split at ${at}: ${second}`);
}

/** structured-output's first message as `id` with `text`, streamed, framed and stopped for `stop`; `prompt` names the turn's push. */
export function message(events: readonly RecordedEvent[], id: string, text: string, stop: string, serial: string, prompt?: string): RecordedEvent[] {
  return [9, 10, 11, 14, 15, 16, 17].map((index) => copy(events[index]!, `${serial}${index}`, (frame) => {
    if (frame.api_message_id) frame.api_message_id = id;
    if (frame.event?.type === 'message_start') frame.event.message.id = id;
    if (frame.event?.type === 'content_block_delta') frame.event.delta.text = text;
    if (frame.event?.type === 'message_delta') frame.event.delta.stop_reason = stop;
    if (frame.type === 'assistant') Object.assign(frame.message, { id, content: [{ type: 'text', text }] });
    if (prompt && frame.user_message_uuids) Object.assign(frame, { user_message_uuid: prompt, user_message_uuids: [prompt] });
  }));
}

/** The reviewer's reproduction: a reply cut at max_tokens inside the key, Claude's recovery nudge, and the continuation; or the continuation in the next turn. */
export function continued(cut: string, continuation: string, nextTurn: boolean): ClaudeCodeSdkFixture {
  return editedRecording('structured-output', (events) => {
    const nudge = copy(events[18]!, 'n', (frame) => {
      Object.assign(frame, { isMeta: true });
      frame.message.content = [{ type: 'text', text: 'Output token limit hit. Resume directly, with no apology and no recap.' }];
    });
    if (!nextTurn) {
      return [...events.slice(0, 9), ...message(events, 'msg_fake_cut', cut, 'max_tokens', 'c'), nudge,
        ...message(events, 'msg_fake_continuation', continuation, 'end_turn', 'd'), ...events.slice(38)];
    }
    const prompt = '00000000-0000-4000-8000-00000000b001';
    const second = copy(events[38]!, 'r', (frame) => { frame.user_message_uuids = [prompt]; });
    return [...events.slice(0, 9), ...message(events, 'msg_fake_cut', cut, 'max_tokens', 'c'), events[38]!,
      { ...events[2]!, message: { ...events[2]!.message, uuid: prompt } }, events[7]!,
      ...message(events, 'msg_fake_continuation', continuation, 'end_turn', 'd', prompt), second, ...events.slice(39)];
  });
}

/** A reply cut inside the key, a continuation that starts inside it and is cut again before the key ends, and the last continuation. */
export function twiceContinued(cut: string, middle: string, last: string): ClaudeCodeSdkFixture {
  return editedRecording('structured-output', (events) => {
    const nudge = (serial: string) => copy(events[18]!, serial, (frame) => {
      Object.assign(frame, { isMeta: true });
      frame.message.content = [{ type: 'text', text: 'Output token limit hit. Resume directly, with no apology and no recap.' }];
    });
    return [...events.slice(0, 9), ...message(events, 'msg_fake_cut', cut, 'max_tokens', 'c'), nudge('a'),
      ...message(events, 'msg_fake_middle', middle, 'max_tokens', 'e'), nudge('b'),
      ...message(events, 'msg_fake_continuation', last, 'end_turn', 'd'), ...events.slice(38)];
  });
}

/** Claude's api_retry after an attempt failed mid-stream. */
export const apiRetry = (events: readonly RecordedEvent[]) => ({ kind: 'message', message: { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10,
  retry_delay_ms: 500, error_status: 529, error: 'server_error', uuid: '00000000-0000-4000-8000-0000000f0001', session_id: events[7]!.message.session_id } });
export const CRASH = { kind: 'error', name: 'Error', message: 'Claude Code process terminated by signal SIGKILL' };

/**
 * An attempt that streams `partial` (after a first block `done`, when given) and fails, Claude's api_retry, then the retried request:
 * its whole reply `reply`, or, with `fails`, the start of it before Claude Code dies too.
 */
export function retried(partial: string, reply: string, options: Readonly<{ fails?: boolean; done?: string }> = {}): ClaudeCodeSdkFixture {
  return editedRecording('structured-output', (events) => {
    const [start, block, delta] = message(events, 'msg_fake_attempt', partial, 'end_turn', 'a');
    const first = options.done === undefined ? [] : [block!, copy(delta!, 'f1', (frame) => { frame.event.delta.text = options.done; }),
      copy(events[14]!, 'f2', (frame) => Object.assign(frame.message, { id: 'msg_fake_attempt', content: [{ type: 'text', text: options.done }] })),
      copy(events[15]!, 'f3', (frame) => { frame.api_message_id = 'msg_fake_attempt'; })];
    const open = options.done === undefined ? [block!, delta!]
      : [copy(block!, 'f4', (frame) => { frame.event.index = 1; }), copy(delta!, 'f5', (frame) => { frame.event.index = 1; })];
    const again = message(events, 'msg_fake_retried', reply, 'end_turn', 'b');
    return [...events.slice(0, 9), start!, ...first, ...open, apiRetry(events),
      ...(options.fails ? [...again.slice(0, 3), CRASH] : [...again, ...events.slice(38)])];
  });
}

/** Each assistant item's text and how it settled, in the order the items started. */
export function settled(events: readonly AgentEvent[]) {
  const found = new Map<string, { text: string; status?: string; at?: number }>();
  events.forEach((event, index) => {
    const payload = event.payload as { itemId?: string; itemKind?: string; delta?: string; status?: string };
    if (event.type === 'item.started' && payload.itemKind === 'assistant_message' && !payload.itemId!.endsWith(':final')) found.set(payload.itemId!, { text: '' });
    const entry = payload.itemId ? found.get(payload.itemId) : undefined;
    if (entry && event.type === 'content.delta') entry.text += payload.delta;
    if (entry && event.type === 'item.completed') Object.assign(entry, { status: payload.status, at: index });
  });
  return [...found.values()];
}
