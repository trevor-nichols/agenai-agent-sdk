// ------------------------------------------------------------------------------------------------
//                liveDetails.test.ts - Native details published live and kept by every teardown (checklist 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording, type RecordedEvent } from './support/recordings.js';

const BASH_RESULT = 23;
const CRASH: RecordedEvent = { kind: 'error', name: 'Error', message: 'Claude Code process terminated by signal SIGKILL' };
const progress = (session: string): RecordedEvent => ({ kind: 'message', message: {
  type: 'tool_progress', tool_use_id: 'toolu_fake0001', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 2.5,
  uuid: '00000000-0000-4000-8000-00000000d101', session_id: session,
} });

async function turn(t: Parameters<typeof openTestInstance>[0], change: (events: RecordedEvent[]) => RecordedEvent[]) {
  const { instance, directory } = await openTestInstance(t, [editedRecording('native-turn', change)]);
  const { session } = await openTestSession(instance, directory);
  const record = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  await session.close({ reason: 'shutdown' });
  return record.events;
}

/** The Bash item's snapshots as (type, status, duration), each run of identical ones once (its input grows in several as Claude streams it). */
const bash = (events: readonly AgentEvent[]) => events.filter((event) => event.type.startsWith('item.')
  && (event.providerRefs as { itemId?: string } | undefined)?.itemId?.endsWith('toolu_fake0001'))
  .map((event) => [event.type, (event.payload as { status: string }).status, (event.payload as { details?: { durationMs?: number } }).details?.durationMs])
  .filter((entry, index, all) => index === 0 || JSON.stringify(entry) !== JSON.stringify(all[index - 1]));

test('Claude\'s elapsed time for a running command is its duration, live and once the result arrives', { timeout: 20_000 }, async (t) => {
  const events = await turn(t, (events) => [...events.slice(0, BASH_RESULT), progress(events[BASH_RESULT]!.message.session_id), ...events.slice(BASH_RESULT)]);
  // The item opens as Claude streams the call, and takes its whole input from Claude's assistant frame before any duration.
  assert.deepEqual(bash(events), [['item.started', 'in_progress', undefined], ['item.updated', 'in_progress', undefined],
    ['item.updated', 'in_progress', 2500], ['item.completed', 'completed', 2500]]);
});

test('a crash after Claude reported a command\'s elapsed time keeps that duration on the settled item', { timeout: 20_000 }, async (t) => {
  const events = await turn(t, (events) => [...events.slice(0, BASH_RESULT), progress(events[BASH_RESULT]!.message.session_id), CRASH]);
  assert.deepEqual(bash(events).at(-1), ['item.completed', 'failed', 2500]);
});

test('a crash before a hook responds keeps the output Claude streamed for it on the settled item', { timeout: 20_000 }, async (t) => {
  const hook = { type: 'system', hook_id: 'hook-live', hook_name: 'PostToolUse', hook_event: 'PostToolUse' };
  const events = await turn(t, (events) => {
    const session = events[BASH_RESULT]!.message.session_id;
    const frame = (subtype: string, extra: Record<string, unknown> = {}): RecordedEvent => ({ kind: 'message', message: { ...hook, subtype, session_id: session, ...extra } });
    return [...events.slice(0, BASH_RESULT), frame('hook_started'), frame('hook_progress', { output: 'checked 3 files', stdout: 'checked 3 files', stderr: '' }), CRASH];
  });
  const items = events.filter((event) => event.type.startsWith('item.') && (event.payload as { title?: string }).title === 'PostToolUse')
    .map((event) => [event.type, (event.payload as { status: string }).status, (event.payload as { details?: { actionSummary?: string } }).details?.actionSummary]);
  assert.deepEqual(items, [['item.started', 'in_progress', undefined], ['item.updated', 'in_progress', 'checked 3 files'], ['item.completed', 'failed', 'checked 3 files']]);
});

test('a hook\'s output reaches its item\'s stream whole and live, beyond what a summary holds, and a crash flushes it', { timeout: 20_000 }, async (t) => {
  const hook = { type: 'system', hook_id: 'hook-long', hook_name: 'PostToolUse', hook_event: 'PostToolUse' };
  const [first, whole] = ['checked 3 files\n', `checked 3 files\n${'line of hook output\n'.repeat(200)}done`];
  const stream = (events: readonly AgentEvent[]) => {
    const started = events.find((event) => event.type === 'item.started' && (event.payload as { title?: string }).title === 'PostToolUse')!;
    return events.filter((event) => event.type === 'content.delta' && (event.payload as { itemId: string }).itemId === (started.payload as { itemId: string }).itemId)
      .map((event) => [(event.payload as { streamKind: string }).streamKind, (event.payload as { delta: string }).delta]);
  };
  for (const crash of [false, true]) {
    const events = await turn(t, (events) => {
      const session = events[BASH_RESULT]!.message.session_id;
      const frame = (subtype: string, extra: Record<string, unknown> = {}): RecordedEvent => ({ kind: 'message', message: { ...hook, subtype, session_id: session, ...extra } });
      const response = frame('hook_response', { output: whole, stdout: whole, stderr: '', exit_code: 0, outcome: 'success' });
      return [...events.slice(0, BASH_RESULT), frame('hook_started'), frame('hook_progress', { output: first, stdout: first, stderr: '' }),
        ...crash ? [frame('hook_progress', { output: whole, stdout: whole, stderr: '' }), CRASH] : [response, ...events.slice(BASH_RESULT)]];
    });
    const deltas = stream(events);
    assert.ok(whole.length > 2_000 && deltas.every(([kind]) => kind === 'unknown'), JSON.stringify(deltas).slice(0, 200));
    assert.equal(deltas.map(([, delta]) => delta).join(''), whole, crash ? 'crash' : 'response');
    assert.equal(deltas[0]![1], first, 'the progress is published live, before the rest');
  }
});
