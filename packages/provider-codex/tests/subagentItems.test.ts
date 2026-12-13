// ------------------------------------------------------------------------------------------------
//                subagentItems.test.ts - A subagent's items publish in the parent turn as the subagent's own - Dependencies: subagentTurn, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import {
  SPAWN_CHILD,
  child,
  childItem,
  childTurnEnd,
  isItemStarted,
  parentNote,
  parentTurn,
  turnStarted,
} from './support/subagentTurn.js';

// ------------------------------------------------------------------------------------------------
//                Native Fixtures
// ------------------------------------------------------------------------------------------------

const CHILD_TEXT = '  Tests pass.\n';
const CHILD_DIFF = '+export const parse = () => [];\n';

/** Shapes from codex-cli 0.167.2's generated schema, each on the subagent's thread and turn. */
const CHILD_WORK: readonly CodexAppServerInboundMessage[] = [
  turnStarted('thread-child', 'turn-child'),
  childItem('item/started', { type: 'agentMessage', id: 'child-text', text: '' }),
  child('item/agentMessage/delta', 'turn-child', { itemId: 'child-text', delta: CHILD_TEXT }),
  childItem('item/completed', { type: 'agentMessage', id: 'child-text', text: CHILD_TEXT }),
  childItem('item/started', { type: 'plan', id: 'child-plan', text: '' }),
  child('item/plan/delta', 'turn-child', { itemId: 'child-plan', delta: '  Run' }),
  child('item/plan/delta', 'turn-child', { itemId: 'child-plan', delta: ' tests.\n' }),
  childItem('item/completed', { type: 'plan', id: 'child-plan', text: '  Run tests.\n' }),
  childItem('item/started', { type: 'reasoning', id: 'child-reasoning', summary: [], content: [] }),
  child('item/reasoning/summaryTextDelta', 'turn-child', { itemId: 'child-reasoning', summaryIndex: 0, delta: ' Checking' }),
  child('item/reasoning/summaryTextDelta', 'turn-child', { itemId: 'child-reasoning', summaryIndex: 0, delta: '.\n' }),
  childItem('item/completed', { type: 'reasoning', id: 'child-reasoning', summary: [' Checking.\n'], content: [] }),
  childItem('item/started', { type: 'commandExecution', id: 'child-command', command: 'pnpm test', cwd: '/workspace', status: 'inProgress', commandActions: [] }),
  childItem('item/completed', {
    type: 'commandExecution', id: 'child-command', command: 'pnpm test', cwd: '/workspace', status: 'completed', exitCode: 0, durationMs: 5, commandActions: [] }),
  childItem('item/started', { type: 'fileChange', id: 'child-patch', status: 'inProgress',
    changes: [{ path: 'src/parse.ts', kind: { type: 'add' }, diff: CHILD_DIFF }] }),
  childItem('item/completed', { type: 'fileChange', id: 'child-patch', status: 'completed',
    changes: [{ path: 'src/parse.ts', kind: { type: 'add' }, diff: CHILD_DIFF }] }),
  childItem('item/completed', {
    type: 'mcpToolCall', id: 'child-mcp', server: 'docs', tool: 'search', status: 'completed', arguments: {}, result: { content: [] } }),
  childItem('item/completed', { type: 'dynamicToolCall', id: 'child-dynamic', namespace: 'browser', tool: 'open', status: 'completed', arguments: {}, success: true }),
  childItem('item/completed', { type: 'webSearch', id: 'child-search', query: 'parser tests', action: { type: 'search', query: 'parser tests' } }),
  child('turn/plan/updated', 'turn-child', { explanation: null, plan: [{ step: 'Run the tests', status: 'inProgress' }] }),
  child('turn/diff/updated', 'turn-child', { diff: `diff --git a/src/parse.ts b/src/parse.ts\n${CHILD_DIFF}` }),
  child('thread/tokenUsage/updated', 'turn-child', { tokenUsage: {
    total: { totalTokens: 35, inputTokens: 30, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
    last: { totalTokens: 35, inputTokens: 30, cachedInputTokens: 0, outputTokens: 5, reasoningOutputTokens: 0 },
  } }),
  childTurnEnd('turn-child', 'completed'),
];
const CHILD_ITEMS = ['child-text', 'child-plan', 'child-reasoning', 'child-command', 'child-patch', 'child-mcp', 'child-dynamic', 'child-search'];

const refs = (event: AgentEvent) => [event.providerRefs?.conversationId, event.providerRefs?.turnId];
const ofItem = (events: readonly AgentEvent[], itemId: string) => events.filter((event) => event.providerRefs?.itemId === itemId);
const streamed = (events: readonly AgentEvent[], itemId: string, streamKind: string) => ofItem(events, itemId)
  .flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === streamKind ? [event.payload.delta] : []).join('');

// ------------------------------------------------------------------------------------------------
//                The Subagent's Own Items
// ------------------------------------------------------------------------------------------------

test("a subagent's items and text publish in the parent turn as the subagent's, and its turn's plan, diff, usage and end stay its own", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, ...CHILD_WORK, parentNote('turn-parent', 'parent-note')]);
  const events = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's turn");
  turn.completeParent();
  const closing = await turn.read();

  for (const itemId of CHILD_ITEMS) {
    const lifecycle = ofItem(events, itemId).filter((event) => event.type.startsWith('item.'));
    assert.deepEqual(lifecycle.map((event) => event.type).filter((type) => type !== 'item.updated').at(-1), 'item.completed', itemId);
    assert.ok(lifecycle.every((event) => event.type !== 'item.completed' || event.payload.status === 'completed'), itemId);
    assert.ok(ofItem(events, itemId).every((event) => refs(event).join() === 'thread-child,turn-child'), itemId);
  }
  assert.equal(streamed(events, 'child-text', 'assistant_text'), CHILD_TEXT);
  assert.equal(streamed(events, 'child-patch', 'file_change_output'), CHILD_DIFF);
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' && refs(event)[0] === 'thread-child'
    ? [[event.providerRefs?.itemId, event.payload.streamKind, event.payload.delta]] : []), [
    ['child-text', 'assistant_text', CHILD_TEXT],
    ['child-plan', 'plan_text', '  Run'],
    ['child-plan', 'plan_text', ' tests.\n'],
    ['child-reasoning', 'reasoning_summary', ' Checking'],
    ['child-reasoning', 'reasoning_summary', '.\n'],
    ['child-patch', 'file_change_output', CHILD_DIFF],
    [undefined, 'plan_text', '- [~] Run the tests'],
  ]);
  const all = [...events, ...closing];
  const diff = all.find((event) => event.type === 'artifact.referenced');
  assert.ok(diff?.type === 'artifact.referenced' && diff.payload.artifact.kind === 'diff');
  assert.deepEqual(refs(diff), ['thread-child', 'turn-child']);
  assert.deepEqual(all.filter((event) => ['turn.plan.updated', 'turn.diff.updated', 'context.usage.updated'].includes(event.type)), []);
  assert.ok(all.filter((event) => event.type === 'usage.observed').every((event) => refs(event)[0] !== 'thread-child'));
  assert.deepEqual(closing.map((event) => event.type).slice(-1), ['turn.completed']);
  const end = closing.at(-1);
  assert.ok(end?.type === 'turn.completed' && end.payload.outcome === 'completed');
  assert.deepEqual(ofItem(closing, 'parent-note').map((event) => event.type), ['item.completed']);
});

test("a subagent's turn end settles only the items that turn left open, with that turn's own outcome as Codex spells it", async (t) => {
  const command = (id: string, turnId: string) => childItem('item/started', {
    type: 'commandExecution', id, command: 'pnpm test', cwd: '/workspace', status: 'inProgress', commandActions: [] }, turnId);
  const turn = await parentTurn(t, [
    SPAWN_CHILD,
    command('child-stopped', 'turn-child-1'),
    childTurnEnd('turn-child-1', 'interrupted'),
    command('child-broken', 'turn-child-2'),
    childTurnEnd('turn-child-2', 'failed'),
    command('child-respelled', 'turn-child-3'),
    childTurnEnd('turn-child-3', 'Interrupted'),
    parentNote('turn-parent', 'parent-note'),
  ]);
  const events = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's turns");
  const closed = events.flatMap((event) => event.type === 'item.completed' && refs(event)[0] === 'thread-child'
    ? [[event.providerRefs?.itemId, event.payload.status, ...refs(event)]] : []);

  assert.deepEqual(closed, [
    ['child-stopped', 'canceled', 'thread-child', 'turn-child-1'],
    ['child-broken', 'failed', 'thread-child', 'turn-child-2'],
    // A spelling Codex does not send is no interrupt: the turn ended without known success.
    ['child-respelled', 'failed', 'thread-child', 'turn-child-3'],
  ]);
  assert.ok(!events.some((event) => event.type === 'turn.completed'));
  turn.completeParent();
  assert.deepEqual((await turn.read()).filter((event) => event.type === 'provider.diagnostic'), []);
});

test("a subagent's error is a warning with Codex's own message, and a retry Codex announces is one too", async (t) => {
  const error = (message: string, willRetry: boolean) => child('error', 'turn-child', { willRetry, error: {
    message, codexErrorInfo: null, additionalDetails: null } });
  const turn = await parentTurn(t, [
    SPAWN_CHILD, error('Reconnecting to the model.', true), error('The model stream ended.', false), parentNote('turn-parent', 'parent-note'),
  ]);
  const events = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's errors");
  const warnings = events.flatMap((event) => event.type === 'runtime.warning' ? [[event.payload.code, event.payload.message, ...refs(event)]] : []);

  assert.deepEqual(warnings, [
    ['codex_subagent_retrying', 'Reconnecting to the model.', 'thread-child', 'turn-child'],
    ['codex_subagent_error', 'The model stream ended.', 'thread-child', 'turn-child'],
  ]);
  assert.ok(!events.some((event) => event.type === 'runtime.error' || event.type === 'runtime.retrying'));
  turn.completeParent();
  const end = (await turn.read()).at(-1);
  assert.ok(end?.type === 'turn.completed' && end.payload.outcome === 'completed');
});
