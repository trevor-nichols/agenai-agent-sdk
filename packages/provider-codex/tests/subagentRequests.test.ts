// ------------------------------------------------------------------------------------------------
//                subagentRequests.test.ts - Subagent requests through the parent turn and compaction - Dependencies: subagentTurn, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { settleWithin } from './support/providerExecutionReader.js';
import {
  CHILD_APPROVAL,
  CHILD_ELICITATION,
  CHILD_PERMISSIONS,
  SPAWN_CHILD,
  answer,
  isItemStarted,
  opened,
  openedRequestIds,
  parentNote,
  parentTurn,
  resolved,
  sentRequest,
  turnCompleted,
  turnStarted,
} from './support/subagentTurn.js';

// ------------------------------------------------------------------------------------------------
//                Subagent Requests Through The Parent Turn
// ------------------------------------------------------------------------------------------------

const closedItems = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => event.type === 'item.completed' ? [[event.providerRefs?.itemId, event.payload.status]] : []);
const leftOpen = (events: readonly AgentEvent[]) => events.flatMap((event) =>
  event.type === 'provider.diagnostic' && event.payload.code === 'codex_subagent_item_open'
    ? [[event.providerRefs?.conversationId, event.providerRefs?.itemId]] : []);
/** Codex completed neither: the parent's own item fails with its turn, the subagent's stays open for its own evidence. */
const PARENT_END = { closed: [['parent-note', 'failed']], open: [['thread-child', 'child-command']] };

test("subagent requests open in the parent turn and get Codex's own cancel when that turn ends first", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, CHILD_APPROVAL, CHILD_PERMISSIONS, CHILD_ELICITATION, parentNote('turn-parent', 'parent-note')]);
  const first = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's requests");
  assert.deepEqual(opened(first).map((event) => [event.providerRefs?.conversationId, event.providerRefs?.requestId]),
    [['thread-child', 'child-approval']]);
  assert.deepEqual(turn.answers(), []);

  turn.completeParent();
  const closing = await turn.read();
  assert.deepEqual(closing.map((event) => event.type), ['request.unavailable', 'item.completed', 'provider.diagnostic', 'turn.completed']);
  assert.deepEqual({ closed: closedItems(closing), open: leftOpen(closing) }, PARENT_END);
  const [approval] = opened(first);
  assert.ok(approval?.type === 'request.opened' && closing[0]?.type === 'request.unavailable');
  assert.deepEqual(closing[0].payload, { requestId: approval.payload.request.requestId, reason: 'withdrawn' });
  assert.deepEqual(turn.answers(), [
    { id: 'child-approval', result: { decision: 'decline' } },
    { id: 'child-permissions', result: { permissions: {} } },
    { id: 'child-elicitation', result: { action: 'cancel' } },
  ]);
});

test('concurrent Codex requests open one at a time, in order, as each is answered', async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, CHILD_APPROVAL, CHILD_PERMISSIONS, CHILD_ELICITATION, parentNote('turn-parent', 'parent-note')]);
  // Codex's later message is read only after both later requests were routed, so neither opened early nor was answered.
  const first = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's requests");
  assert.deepEqual(openedRequestIds(first), ['child-approval']);
  assert.deepEqual(turn.answers(), []);

  await answer(turn.execution, opened(first)[0]);
  turn.push(resolved('thread-child', 'child-approval'));
  const second = await turn.read();
  assert.deepEqual(openedRequestIds(second), ['child-permissions']);
  const [permissions] = opened(second);
  assert.ok(permissions?.type === 'request.opened' && permissions.payload.request.requestKind === 'approval');
  assert.equal(permissions.payload.request.subject.title, 'Codex permissions');
  assert.deepEqual(permissions.payload.request.options.map(({ optionId }) => optionId), ['turn', 'strictAutoReview', 'session', 'decline']);

  await answer(turn.execution, permissions, 'turn');
  turn.push(resolved('thread-child', 'child-permissions'));
  assert.deepEqual(openedRequestIds(await turn.read()), ['child-elicitation']);
  assert.deepEqual(turn.answers(), [
    { id: 'child-approval', result: { decision: 'accept' } },
    { id: 'child-permissions', result: { permissions: { network: { enabled: true } }, scope: 'turn' } },
  ]);
});

test('a waiting request Codex clears itself never opens and gets no answer', async (t) => {
  // The subagent's turn ends, so Codex clears both of its pending requests.
  const turn = await parentTurn(t, [
    SPAWN_CHILD, CHILD_APPROVAL, CHILD_PERMISSIONS,
    resolved('thread-child', 'child-permissions'), resolved('thread-child', 'child-approval'),
    parentNote('turn-parent', 'parent-note'),
  ]);
  const events = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after Codex cleared both requests");
  assert.deepEqual(events.slice(-4).map((event) => event.type),
    ['request.opened', 'turn.state_changed', 'request.unavailable', 'item.started']);
  assert.deepEqual(openedRequestIds(events), ['child-approval']);
  const [first, cleared] = [opened(events)[0], events.at(-2)];
  assert.ok(first?.type === 'request.opened' && cleared?.type === 'request.unavailable');
  assert.deepEqual(cleared.payload, { requestId: first.payload.request.requestId, reason: 'withdrawn' });
  turn.completeParent();
  const closing = await turn.read();
  assert.deepEqual(closing.map((event) => event.type), ['item.completed', 'provider.diagnostic', 'turn.completed']);
  assert.deepEqual({ closed: closedItems(closing), open: leftOpen(closing) }, PARENT_END);
  assert.deepEqual(turn.answers(), []);
});

test('an open request Codex clears itself closes for the member without another answer', async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, CHILD_APPROVAL, CHILD_PERMISSIONS, parentNote('turn-parent', 'parent-note')]);
  const [first] = opened(await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's requests"));
  turn.push(resolved('thread-child', 'child-approval'));
  turn.push(parentNote('turn-parent', 'later-note'));
  const next = await turn.readUntil(isItemStarted('later-note'), "the parent's message after Codex cleared the open request");
  assert.deepEqual(next.map((event) => event.type),
    ['request.unavailable', 'item.started', 'request.opened', 'turn.state_changed', 'item.started']);
  assert.ok(first?.type === 'request.opened' && next[0]?.type === 'request.unavailable');
  assert.deepEqual(next[0].payload, { requestId: first.payload.request.requestId, reason: 'withdrawn' });
  const [second] = opened(next);
  assert.ok(second?.type === 'request.opened' && second.payload.request.requestKind === 'approval');
  assert.equal(second.payload.request.subject.title, 'Codex permissions');
  assert.deepEqual(turn.answers(), []);
});

// ------------------------------------------------------------------------------------------------
//                Subagent Traffic During Compaction
// ------------------------------------------------------------------------------------------------

const childUsage = (input: number, output: number): CodexAppServerInboundMessage => ({ method: 'thread/tokenUsage/updated', params: {
  threadId: 'thread-child', turnId: 'turn-child', tokenUsage: {
    total: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 },
    last: { totalTokens: input + output, inputTokens: input, cachedInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 },
  } } });
const compactionItem = (method: 'item/started' | 'item/completed'): CodexAppServerInboundMessage =>
  ({ method, params: { threadId: 'thread-parent', turnId: 'turn-compact', item: { id: 'compact-item', type: 'contextCompaction' } } });

test("a subagent's messages during compaction neither fail it nor leave its requests unanswered", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD]);
  turn.completeParent();
  assert.equal((await turn.read()).at(-1)?.type, 'turn.completed');

  // The subagent outlives the parent turn and keeps working while the member compacts the session.
  turn.push(CHILD_APPROVAL);
  turn.push(childUsage(30, 5));
  assert.equal(turn.session.operations.kind, 'supported');
  if (turn.session.operations.kind !== 'supported') return;
  const outputs: AgentProviderOutput[] = [];
  const invocationId = parseAgentOperationInvocationId('codex-compaction-with-subagent');
  const compaction = turn.session.operations.invokeOperation({
    invocation: { invocationId, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('codex-compaction-with-subagent'),
    onOutput: (output) => { outputs.push(output); },
  });
  const request = await sentRequest(turn.codex, 'thread/compact/start');
  for (const message of [
    { id: request.id, result: {} },
    turnStarted('thread-parent', 'turn-compact'),
    turnStarted('thread-child', 'turn-child-2'),
    { method: 'item/agentMessage/delta', params: { threadId: 'thread-child', turnId: 'turn-child-2', itemId: 'child-text', delta: 'Tests' } },
    compactionItem('item/started'),
    { method: 'item/started', params: { threadId: 'thread-parent', turnId: 'turn-compact', item: { id: 'hook-1', type: 'hookPrompt', fragments: [] } } },
    CHILD_PERMISSIONS,
    resolved('thread-child', 'child-permissions'),
    { method: 'item/completed', params: { threadId: 'thread-parent', turnId: 'turn-parent', item: {
      type: 'subAgentActivity', id: 'child-done', kind: 'completed', agentThreadId: 'thread-child', agentPath: 'worker' } } },
    childUsage(50, 9),
    { method: 'future/notification', params: { threadId: 'thread-parent' } },
    compactionItem('item/completed'),
    turnCompleted('thread-parent', 'turn-compact'),
  ] as CodexAppServerInboundMessage[]) turn.push(message);
  assert.deepEqual(await settleWithin(compaction, 'the compaction to complete'), { invocationId, status: 'completed' });
  const events = outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
  assert.deepEqual(events.filter((event) => event.type !== 'usage.observed').map((event) => event.type), ['item.started', 'item.completed']);
  const usage = events.filter((event) => event.type === 'usage.observed').at(-1);
  assert.ok(usage?.type === 'usage.observed' && usage.payload.measurement.kind === 'snapshot');
  const counters = usage.payload.measurement.counters;
  assert.deepEqual([counters.inputTokens, counters.outputTokens].map((count) => 'value' in count ? count.value : null), [50, 9]);
  assert.deepEqual(turn.answers(), []);

  // The next turn publishes what waited in native order, including the approval that arrived before compaction.
  const next = turn.start('codex-subagent-request-turn-2');
  const reading = next.readUntil(isItemStarted('next-note'), "the next turn's own first message");
  await sentRequest(turn.codex, 'turn/start', 'agenai-codex-7');
  turn.push({ id: 'agenai-codex-7', result: { turn: { id: 'turn-next' } } });
  turn.push(turnStarted('thread-parent', 'turn-next'));
  turn.push(parentNote('turn-next', 'next-note'));
  const waiting = await reading;
  assert.deepEqual(waiting.map((event) => event.type),
    ['turn.started', 'item.started', 'artifact.referenced', 'request.opened', 'turn.state_changed', 'content.delta', 'collaboration.updated', 'item.started']);
  assert.ok(waiting[5]?.type === 'content.delta');
  assert.deepEqual([waiting[5].providerRefs?.conversationId, waiting[5].providerRefs?.turnId, waiting[5].payload.delta],
    ['thread-child', 'turn-child-2', 'Tests']);
  assert.ok(waiting[6]?.type === 'collaboration.updated' && waiting[6].payload.node.status === 'completed');
  assert.deepEqual(openedRequestIds(waiting), ['child-approval']);
  await answer(next.execution, opened(waiting)[0]);
  turn.push(resolved('thread-child', 'child-approval'));
  turn.push(turnCompleted('thread-parent', 'turn-next'));
  const closing = await next.read();
  assert.deepEqual(closing.map((event) => event.type), ['item.completed', 'provider.diagnostic', 'turn.completed']);
  // The approval was answered, but Codex never completed the command itself.
  assert.deepEqual({ closed: closedItems(closing), open: leftOpen(closing) },
    { closed: [['next-note', 'failed']], open: [['thread-child', 'child-command']] });
  assert.deepEqual(turn.answers(), [{ id: 'child-approval', result: { decision: 'accept' } }]);
});
