// ------------------------------------------------------------------------------------------------
//                mapperItemEvidence.test.ts - Item statuses, kinds and details come only from Codex's evidence - Dependencies: displayTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { publishDisplayTurn } from './support/displayTurn.js';

const THREAD = 'thread-display';
const TURN = 'turn-display';
const item = (method: 'item/started' | 'item/completed', value: CodexJsonObject) =>
  ({ method, params: { threadId: THREAD, turnId: TURN, item: value } }) as CodexAppServerInboundMessage;
const turnOf = (messages: readonly CodexAppServerInboundMessage[]): CodexRecordedTurn => ({
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [{ method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } }, ...messages],
  afterApproval: [{ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } }],
});
const ofItem = (events: readonly AgentEvent[], itemId: string) => events.filter((event) => event.providerRefs?.itemId === itemId);
const details = (events: readonly AgentEvent[], itemId: string) => {
  const completed = ofItem(events, itemId).find((event) => event.type === 'item.completed');
  assert.ok(completed?.type === 'item.completed', `${itemId} completed`);
  return (completed.payload as { details?: Record<string, unknown> }).details;
};

// ------------------------------------------------------------------------------------------------
//                Statuses The Provider Does Not Know
// ------------------------------------------------------------------------------------------------

const NEWER = 'syntheticNewerStatus';
const UNKNOWN_ENDINGS: Readonly<Record<string, CodexJsonObject>> = {
  'command-newer': { type: 'commandExecution', command: 'pnpm test', cwd: '/workspace', commandActions: [] },
  'patch-newer': { type: 'fileChange', changes: [{ path: 'notes.md', kind: { type: 'add' }, diff: 'notes\n' }] },
  'mcp-newer': { type: 'mcpToolCall', server: 'docs', tool: 'search', arguments: {} },
  'dynamic-newer': { type: 'dynamicToolCall', namespace: 'browser', tool: 'open', arguments: {} },
  'collab-newer': { type: 'collabAgentToolCall', tool: 'wait', senderThreadId: THREAD, receiverThreadIds: [], agentsStates: {} },
  'image-newer': { type: 'imageGeneration', revisedPrompt: null },
};

test('an item Codex completes with a status the provider does not know stays open, updated, until the turn\'s end settles it', async () => {
  const { events } = await publishDisplayTurn(turnOf(Object.entries(UNKNOWN_ENDINGS).flatMap(([id, value]) => [
    item('item/started', { ...value, id, status: value.type === 'imageGeneration' ? 'generating' : 'inProgress' }),
    item('item/completed', { ...value, id, status: NEWER }),
  ])), undefined);
  const end = events.findIndex((event) => event.type === 'turn.completed');

  for (const id of Object.keys(UNKNOWN_ENDINGS)) {
    const lifecycle = ofItem(events, id).filter((event) => event.type.startsWith('item.'));
    assert.deepEqual(lifecycle.map((event) => [event.type, (event.payload as { status: string }).status]),
      [['item.started', 'in_progress'], ['item.updated', 'unknown'], ['item.completed', 'failed']], id);
    assert.equal(events.indexOf(lifecycle.at(-1)!), events.findLastIndex((event) => event.type === 'item.completed' && event.providerRefs?.itemId === id));
    assert.ok(events.indexOf(lifecycle.at(-1)!) > events.findLastIndex((event) => event.type === 'item.updated'), `${id} settles at the turn's end`);
  }
  assert.ok(end > 0 && events[end]?.type === 'turn.completed' && events[end].payload.outcome === 'completed');
});

// ------------------------------------------------------------------------------------------------
//                Codex's Own Kinds, Diffs and Absent Values
// ------------------------------------------------------------------------------------------------

const CHANGES: readonly { readonly path: string; readonly kind: CodexJsonObject; readonly diff: string }[] = [
  { path: 'docs/new.md', kind: { type: 'add' }, diff: 'Hello\n' },
  { path: 'old.txt', kind: { type: 'delete' }, diff: 'bye\n' },
  { path: 'src/a.ts', kind: { type: 'update', move_path: 'src/b.ts' }, diff: '@@ -1 +1 @@\n-a\n+b\n' },
  { path: 'src/c.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-c\n+d\n' },
];

test("a file change publishes Codex's kinds and its own diffs, and nothing Codex left out is filled in", async () => {
  const { events } = await publishDisplayTurn(turnOf([
    item('item/started', { type: 'fileChange', id: 'patch-1', status: 'inProgress', changes: [...CHANGES] }),
    item('item/completed', { type: 'fileChange', id: 'patch-1', status: 'completed', changes: [...CHANGES] }),
    item('item/completed', { type: 'fileChange', id: 'patch-unstarted', status: 'completed', changes: [CHANGES[0]!] }),
    item('item/completed', { type: 'commandExecution', id: 'command-1', command: ['pnpm', 'test'], cwd: '/workspace', status: 'completed', commandActions: [] }),
    item('item/completed', { type: 'hookPrompt', id: 'hook-1', fragments: [{ text: 'Run the linter.', hookRunId: 'run-unseen' }] }),
    item('item/completed', { type: 'webSearch', id: 'search-1', query: 'parser tests', action: { type: 'syntheticNewerAction' } }),
  ]), undefined);

  assert.deepEqual(details(events, 'patch-1')?.changes, [
    { path: 'docs/new.md', changeKind: 'created' },
    { path: 'old.txt', changeKind: 'deleted' },
    { path: 'src/b.ts', changeKind: 'renamed' },
    { path: 'src/c.ts', changeKind: 'modified' },
  ]);
  const diff = (itemId: string) => ofItem(events, itemId).flatMap((event) =>
    event.type === 'content.delta' && event.payload.streamKind === 'file_change_output' ? [event.payload.delta] : []).join('');
  assert.equal(diff('patch-1'), CHANGES.map((change) => change.diff).join(''));
  // Codex asks to approve a change without starting its item (bespoke_event_handling.rs:642-669), so it may first appear completed.
  assert.equal(diff('patch-unstarted'), 'Hello\n');
  // Codex's command is a string (`CommandExecutionThreadItem.command`); an array is not joined into one.
  assert.deepEqual(details(events, 'command-1'), { workingPath: '.' });
  assert.deepEqual(details(events, 'hook-1'), { actionSummary: 'Hook prompt' });
  assert.deepEqual(details(events, 'search-1'), { querySummary: 'parser tests' });
});
