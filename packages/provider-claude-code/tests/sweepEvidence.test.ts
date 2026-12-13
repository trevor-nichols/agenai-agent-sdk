// ------------------------------------------------------------------------------------------------
//                sweepEvidence.test.ts - Native evidence, unknown statuses, exact text, channel holds
// ------------------------------------------------------------------------------------------------
// Checklist items 2, 6, 8 and 10: values only from Claude's own evidence, unknown statuses that settle
// nothing, native text neither trimmed nor joined, and a credential hold that only its own channel continues.

import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { backgroundAgent, collaborationNodes, editedRecording, type RecordedEvent } from './support/recordings.js';

const KEY = 'sk-ant-api03-FAKE-sweep-key-0000';

async function turns(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture, count = 1, options: Partial<ClaudeCodeProviderOptions> = {}) {
  const { instance, directory } = await openTestInstance(t, [fixture], options);
  const { session } = await openTestSession(instance, directory);
  const events: AgentEvent[] = [];
  for (let index = 1; index <= count; index += 1) events.push(...(await runTestTurn(session as never, 'Go.', approve('allow-once'), `turn-${index}`)).events);
  await session.close({ reason: 'shutdown' });
  return Object.assign(events, { workspaces: [directory, realpathSync(directory)] });
}

const deltasOf = (events: readonly AgentEvent[], streamKind: string) => events.filter((event) => event.type === 'content.delta'
  && (event.payload as { streamKind: string }).streamKind === streamKind).map((event) => (event.payload as { delta: string }).delta);
const IDENTITY = new Set(['occurredAt', 'observationId', 'scopeId', 'populationId', 'createdAt', 'updatedAt', 'terminalAt', 'conversationId', 'historyAnchor', 'containedIn', 'requestId']);
/** Stream text joined per item (a held prefix moves chunk boundaries, never text), per-run identities dropped. */
function stable(events: AgentEvent[] & { workspaces: string[] }): string {
  const joined: unknown[] = [];
  const streams = new Map<string, { delta: string }>();
  for (const event of events) {
    if (event.type !== 'content.delta') { joined.push(event); continue; }
    const payload = event.payload as { itemId: string; streamKind: string; delta: string };
    const key = `${payload.itemId}\0${payload.streamKind}`;
    const stream = streams.get(key);
    if (stream) { stream.delta += payload.delta; continue; }
    const copy = { ...payload };
    streams.set(key, copy);
    joined.push({ ...event, payload: copy });
  }
  const text = JSON.stringify(joined, (key, value: unknown) => (IDENTITY.has(key) ? undefined : value));
  return events.workspaces.reduce((result, workspace) => result.replaceAll(workspace, '<workspace>'), text);
}
const before = (events: RecordedEvent[], index: number, ...inserted: RecordedEvent[]) =>
  [...events.slice(0, index), ...inserted.map((message) => ({ kind: 'message', message: { session_id: events[index]!.message.session_id, ...message } })), ...events.slice(index)];

test('a file Claude created is created, an edited one modified, each with Claude\'s own diff', { timeout: 20_000 }, async (t) => {
  const events = await turns(t, editedRecording('native-turn', () => undefined));
  const changes = events.filter((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'file_change')
    .map((event) => (event.payload as { details: { changes: { changeKind: string }[] } }).details.changes[0]!.changeKind);
  assert.deepEqual(changes, ['created', 'modified']);
  const diff = deltasOf(events, 'file_change_output').join('');
  assert.ok(diff.includes('--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,1 @@\n+alpha\n\\ No newline at end of file\n'), diff);
  assert.ok(diff.includes('--- a/notes.txt\n+++ b/notes.txt\n@@ -1,1 +1,1 @@\n-alpha\n'), diff);
});

test('an Edit of a file that did not exist is created, from Claude\'s missing originalFile', { timeout: 20_000 }, async (t) => {
  const events = await turns(t, editedRecording('native-turn', (events) => { events[92]!.message.tool_use_result.originalFile = null; }));
  const kinds = events.filter((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'file_change')
    .map((event) => (event.payload as { details: { changes: { changeKind: string }[] } }).details.changes[0]!.changeKind);
  assert.deepEqual(kinds, ['created', 'created']);
});

test('a hook outcome Claude does not document leaves the item open, with Claude\'s output, until a known outcome settles it', { timeout: 20_000 }, async (t) => {
  const hook = { type: 'system', hook_id: 'hook-sweep', hook_name: 'PostToolUse', hook_event: 'PostToolUse' };
  const events = await turns(t, editedRecording('native-turn', (events) => before(events, 245,
    { ...hook, subtype: 'hook_started' }, { ...hook, subtype: 'hook_response', outcome: 'deferred_v2', output: 'still checking' },
    { ...hook, subtype: 'hook_response', outcome: 'success', output: 'ok' })));
  const items = events.filter((event) => event.type.startsWith('item.') && (event.payload as { title?: string }).title === 'PostToolUse')
    .map((event) => [event.type, (event.payload as { status: string }).status,
      (event.payload as { details?: { actionSummary?: string } }).details?.actionSummary]);
  assert.deepEqual(items, [['item.started', 'in_progress', undefined], ['item.updated', 'in_progress', 'still checking'], ['item.completed', 'completed', 'ok']]);
});

test('a background command status Claude does not document completes nothing; a known one does', { timeout: 20_000 }, async (t) => {
  const task = { type: 'system', subtype: 'task_notification', task_id: 'bg-sweep' };
  const events = await turns(t, editedRecording('native-turn', (events) => {
    events[23]!.message.tool_use_result.backgroundTaskId = 'bg-sweep';
    return before(events, 245, { ...task, status: 'parked_v2' }, { ...task, status: 'completed', summary: 'Done.' });
  }));
  const completed = events.filter((event) => event.type === 'item.completed' && (event.payload as { itemId: string }).itemId.startsWith('claude-task:'));
  assert.deepEqual(completed.map((event) => (event.payload as { status: string }).status), ['completed']);
});

test('a subagent notification with an unknown status keeps its node open, with its summary, until known evidence', { timeout: 20_000 }, async (t) => {
  const events = await turns(t, backgroundAgent([
    { subtype: 'task_notification', task_id: 'task_background', run_id: 'run-1', status: 'parked_v2', summary: 'Waiting on input.' },
    { subtype: 'task_notification', task_id: 'task_background', run_id: 'run-1', status: 'completed', summary: 'Done.' },
  ], 'local_agent', [{ subtype: 'status', status: null }]), 2);
  const nodes = collaborationNodes(events);
  assert.ok(nodes.some((node) => node.status === 'running' && node.progress === 'Waiting on input.'));
  assert.deepEqual(nodes.filter((node) => node.terminalAt).map((node) => [node.status, node.progress]), [['completed', 'Done.']]);
});

test('stdout and stderr are published as Claude reported them, never joined with an added newline', { timeout: 20_000 }, async (t) => {
  const events = await turns(t, editedRecording('native-turn', (events) => {
    Object.assign(events[23]!.message.tool_use_result, { stdout: 'out without newline', stderr: 'err text' });
  }));
  assert.deepEqual(deltasOf(events, 'command_output').slice(0, 2), ['out without newline', 'err text']);
});

test('a subagent\'s progress is never trimmed', { timeout: 20_000 }, async (t) => {
  const events = await turns(t, backgroundAgent([
    { subtype: 'task_progress', task_id: 'task_background', run_id: 'run-1', description: '  checking now\n' },
  ], 'local_agent', [{ subtype: 'status', status: null }]), 2);
  assert.ok(!collaborationNodes(events).some((node) => node.progress === 'checking now'));
});

/** The same recording with the key configured and with no credential at all: the public output is the same. */
async function againstBaseline(t: Parameters<typeof openTestInstance>[0], fixture: () => ClaudeCodeSdkFixture, count = 1) {
  const planted = await turns(t, fixture(), count, { credentials: { apiKey: KEY } });
  const baseline = await turns(t, fixture(), count);
  assert.equal(stable(planted), stable(baseline));
  return planted;
}

test('a key split across stdout and stderr is held until their one stream completes it, then replaced whole (D56)', { timeout: 20_000 }, async (t) => {
  const events = await turns(t, editedRecording('native-turn', (events) => {
    Object.assign(events[23]!.message.tool_use_result, { stdout: `tail ${KEY.slice(0, 20)}`, stderr: `${KEY.slice(20)} rest` });
  }), 1, { credentials: { apiKey: KEY } });
  assert.deepEqual(deltasOf(events, 'command_output').slice(0, 2), ['tail ', '[REDACTED] rest']);
});

test('ordinary text ending with a short key prefix is released whole, as without a credential', { timeout: 20_000 }, async (t) => {
  const events = await againstBaseline(t, () => editedRecording('structured-output', (events) => {
    events[12]!.message.event.delta.text = ` capital is Paris ${KEY.slice(0, 12)}`;
    events[13]!.message.event.delta.text = '';
  }));
  assert.ok(deltasOf(events, 'assistant_text').join('').endsWith(`Paris ${KEY.slice(0, 12)}`));
});

/** structured-output's first block streamed as `streamed`, then (unless cut by a crash) Claude's frame with `final`. */
async function heldAtEnd(t: Parameters<typeof openTestInstance>[0], streamed: string, ending: { final: string } | 'crash') {
  return turns(t, editedRecording('structured-output', (events) => {
    events[11]!.message.event.delta.text = streamed;
    if (ending === 'crash') return [...events.slice(0, 12), { kind: 'error', name: 'Error', message: 'Claude Code process terminated by signal SIGKILL' }];
    events[14]!.message.message.content[0].text = ending.final;
    return [...events.slice(0, 12), ...events.slice(14)];
  }), 1, { credentials: { apiKey: KEY } });
}

test('D56: a cut leaves a held fragment at least half the key\'s length as the placeholder, and a shorter one as text', { timeout: 20_000 }, async (t) => {
  const long = await heldAtEnd(t, `Paris ${KEY.slice(0, KEY.length / 2)}`, 'crash');
  assert.equal(deltasOf(long, 'assistant_text').join(''), 'Paris [REDACTED]');
  const short = await heldAtEnd(t, `Paris ${KEY.slice(0, KEY.length / 2 - 1)}`, 'crash');
  assert.equal(deltasOf(short, 'assistant_text').join(''), `Paris ${KEY.slice(0, KEY.length / 2 - 1)}`);
});

test('D56: a short pending fragment stays text; Claude\'s diverging final value is its own native value, replaced on its own', { timeout: 20_000 }, async (t) => {
  const events = await heldAtEnd(t, `Paris ${KEY.slice(0, 8)}`, { final: `Revised: ${KEY} ok` });
  assert.equal(deltasOf(events, 'assistant_text').join(''), `Paris ${KEY.slice(0, 8)}`);
  const summary = events.flatMap((event) => (event.type === 'item.completed' ? [(event.payload as { summary?: string }).summary] : [])).find(Boolean);
  assert.equal(summary, 'Revised: [REDACTED] ok');
});

test('holds are per native value: Claude\'s frame settles the stream\'s held fragment by D56, never continues it', { timeout: 20_000 }, async (t) => {
  const events = await heldAtEnd(t, `Paris ${KEY.slice(0, 20)}`, { final: `Paris ${KEY.slice(0, 20)} and more` });
  assert.equal(deltasOf(events, 'assistant_text').join(''), 'Paris [REDACTED] and more');
  assert.equal(JSON.stringify(events).includes(KEY.slice(0, 20)), false);
});

test('a key split across the stream, Claude\'s frame and the stream again is one public stream: replaced whole, no prefix released', { timeout: 20_000 }, async (t) => {
  const events = await turns(t, editedRecording('structured-output', (events) => {
    events[11]!.message.event.delta.text = `Paris ${KEY.slice(0, 8)}`;
    events[14]!.message.message.content[0].text = `Paris ${KEY.slice(0, 10)}`;
    events[12]!.message.event.delta.text = `${KEY.slice(8)} done`;
    return [...events.slice(0, 12), events[14]!, events[12]!, ...events.slice(15)];
  }), 1, { credentials: { apiKey: KEY } });
  assert.equal(deltasOf(events, 'assistant_text').join(''), 'Paris [REDACTED] done');
  assert.equal(JSON.stringify(events).includes(KEY.slice(0, 8)), false);
});

test('a key prefix a block still holds is not continued by another block\'s text; that block\'s start is judged on its own (rule 4)', { timeout: 20_000 }, async (t) => {
  const frame = (uuid: string, event: object) => ({ type: 'stream_event', event, parent_tool_use_id: null, uuid, api_message_id: 'msg_fake0001' });
  const events = await turns(t, editedRecording('structured-output', (events) => {
    events[13]!.message.event.delta.text = ` ${KEY.slice(0, 14)}`;
    return before(events, 14,
      frame('00000000-0000-4000-8000-00000000e001', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
      frame('00000000-0000-4000-8000-00000000e002', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: `${KEY.slice(14)} next` } }));
  }), 1, { credentials: { apiKey: KEY } });
  const text = deltasOf(events, 'assistant_text');
  // 14 of 32 characters end the first block (under half: ordinary, released at its stop); the second starts with the other 18 (replaced).
  assert.ok(text.includes(KEY.slice(0, 14)));
  assert.ok(text.includes('[REDACTED] next'));
  assert.ok(!JSON.stringify(events).includes(KEY.slice(14)));
});

test('a subagent progress is one native value: ending in half a key or more it is replaced there, a shorter prefix stays (D56)', { timeout: 20_000 }, async (t) => {
  const progress = async (description: string) => collaborationNodes(await turns(t, backgroundAgent([
    { subtype: 'task_progress', task_id: 'task_background', run_id: 'run-1', description },
  ], 'local_agent', [{ subtype: 'status', status: null }]), 2, { credentials: { apiKey: KEY } })).map((node) => node.progress);
  assert.ok((await progress(`Checking ${KEY.slice(0, 16)}`)).includes('Checking [REDACTED]'));
  assert.ok((await progress(`Checking ${KEY.slice(0, 15)}`)).includes(`Checking ${KEY.slice(0, 15)}`));
});
