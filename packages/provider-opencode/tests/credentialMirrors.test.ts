// ------------------------------------------------------------------------------------------------
//                credentialMirrors.test.ts - Snapshot fields that mirror streamed text show what the stream showed (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { readOpenCodeRecording, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION,
  runOpenCodeTurn, select, type OpenCodeHarness } from './support/harness.js';

const native = (type: string, data: Readonly<Record<string, unknown>>, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });

/** A call OpenCode asks permission for, so its approval previews the input on the call's stream, then completes. */
function approved(id: string, name: string, action: string, input: Readonly<Record<string, unknown>>, resources: readonly string[]): OpenCodeRecordedEvent[] {
  const ids = { id, assistantMessageID: `msg_${id}` };
  const requestID = `per_${id}`;
  return [native('session.tool.input.started', { ...ids, name }), native('session.tool.called', { ...ids, input, executed: false }),
    native('permission.asked', { id: requestID, action, resources, save: ['*'], source: { type: 'tool', messageID: ids.assistantMessageID, id },
      metadata: {} }),
    native('permission.replied', { requestID, reply: 'once' }, `permission:${requestID}`),
    native('session.tool.success', { ...ids, content: [{ type: 'text', text: 'done' }], executed: true, metadata: {} })];
}

const CASES = [
  /**
   * The key's first 20 characters are the agent's name and its last 14, under half, begin the description the item
   * summarizes: only the stream, which reads both in order, shows the description's start is the key's.
   */
  approved('call_mirror_task', 'task', 'task', { subagent_type: KEY.slice(0, 20), description: `${KEY.slice(20)} plan`, prompt: 'Plan.' }, []),
  /** A command ending in more than half the key, which D56 replaces on the stream. */
  approved('call_mirror_bash', 'bash', 'bash', { command: `cat ${KEY.slice(0, 20)}` }, ['cat *']),
  /** A path ending in more than half the key. */
  approved('call_mirror_write', 'write', 'edit', { path: `notes/${KEY.slice(0, 20)}`, content: 'x\n' }, ['notes']),
].flat();

let harness: OpenCodeHarness;
let events: readonly AgentEvent[];

before(async () => {
  harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(CASES)] });
  events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => select(request, 'once'));
});

after(async () => harness?.dispose());

/** The call's `unknown` stream: its approval's preview, then its result's text (`done`) for a tool that is not a command. */
const preview = (id: string) => events.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.itemId === id
  && event.payload.streamKind === 'unknown' ? [event.payload.delta] : []).join('');

/** Every value one detail field had across the item's snapshots that carry it. */
function details(id: string, read: (details: Readonly<Record<string, unknown>>) => unknown): unknown[] {
  const values = events.flatMap((event) => (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed')
    && event.providerRefs?.itemId === id && 'details' in event.payload && event.payload.details
    ? [read(event.payload.details as Readonly<Record<string, unknown>>)].filter((value) => value !== undefined) : []);
  return [...new Set(values.map((value) => JSON.stringify(value)))].map((value) => JSON.parse(value) as unknown);
}

test('a subagent call\'s summary shows its description as the stream showed it after the agent\'s name', () => {
  assert.equal(preview('call_mirror_task'), '[REDACTED] plandone');
  assert.deepEqual(details('call_mirror_task', (entry) => entry.actionSummary), ['[REDACTED] plan']);
});

test('a command summary shows the command as the stream showed it, past half of the key replaced', () => {
  assert.equal(preview('call_mirror_bash'), 'cat [REDACTED]');
  assert.deepEqual(details('call_mirror_bash', (entry) => entry.commandSummary), ['cat [REDACTED]']);
});

test('a file change path shows the path as the stream showed it, past half of the key replaced', () => {
  assert.equal(preview('call_mirror_write'), 'notes/[REDACTED]done');
  assert.deepEqual(details('call_mirror_write', (entry) => (entry.changes as { path: string }[] | undefined)?.map(({ path }) => path)),
    [['notes/[REDACTED]']]);
});

/** The recorded plan agent's final answer, ending in more than half the key, which D56 replaces on its stream. */
function planEndingInKey(): readonly OpenCodeRecordedEvent[] {
  const recording = readOpenCodeRecording('plan-agent');
  const last = recording.findLastIndex(({ event }) => event.type === 'session.text.ended');
  const ended = recording[last]!.event;
  const added = ` Use ${KEY.slice(0, 20)}`;
  const delta = { event: { type: 'session.text.delta', data: { ...ended.data, text: undefined, delta: added } } };
  const text = `${String(ended.data.text)}${added}`;
  return [...recording.slice(0, last), delta, { ...recording[last]!, event: { ...ended, data: { ...ended.data, text } } }, ...recording.slice(last + 1)];
}

test('the plan artifact is the plan agent\'s answer as its stream published it, past half of the key replaced', { timeout: 30_000 }, async () => {
  const planned = await createOpenCodeHarness({ events: [planEndingInKey()] });
  try {
    const { outputs, events: turn } = await collectOpenCodeTurn(await planned.createSession(), openCodeTurn('Plan a multiply function', '1', 'plan'));
    const answer = turn.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'assistant_message' ? [event.payload.itemId] : []).at(-1);
    const streamed = turn.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === answer ? [event.payload.delta] : []).join('');
    assert.ok(streamed.endsWith(' Use [REDACTED]'), streamed.slice(-40));
    const [artifact] = outputs.flatMap((output) => output.kind === 'artifact' ? [output.candidate] : []);
    assert.equal(artifact?.source.kind === 'bytes' && Buffer.from(artifact.source.bytes).toString('utf8'), streamed);
  } finally {
    await planned.dispose();
  }
});
