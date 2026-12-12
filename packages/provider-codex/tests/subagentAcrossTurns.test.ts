// ------------------------------------------------------------------------------------------------
//                subagentAcrossTurns.test.ts - A subagent's work outlives the parent turn that saw it start - Dependencies: subagentTurn, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import {
  SPAWN_CHILD,
  child,
  childItem,
  isItemStarted,
  parentNote,
  parentTurn,
  sentRequest,
  turnCompleted,
  turnStarted,
} from './support/subagentTurn.js';

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const command = (status: string, extra = {}) =>
  ({ type: 'commandExecution', id: 'child-command', command: 'pnpm test', cwd: '/workspace', status, commandActions: [], ...extra });
const summary = (events: readonly AgentEvent[]) => events.map((event) =>
  [event.type, event.providerRefs?.conversationId, event.providerRefs?.itemId, ...event.type === 'item.completed' ? [event.payload.status] : []]);

/** Starts the session's next parent turn, Codex answering `turn/start` with `turnId` before it sends `turn/started`. */
async function nextTurn(
  turn: Awaited<ReturnType<typeof parentTurn>>,
  turnId: string,
  waiting: readonly CodexAppServerInboundMessage[],
  requestId = 'agenai-codex-6',
) {
  const next = turn.start(`codex-subagent-${turnId}`);
  const reading = next.readUntil(isItemStarted(`${turnId}-note`), "the next turn's own first message");
  await sentRequest(turn.codex, 'turn/start', requestId);
  for (const message of waiting) turn.push(message);
  turn.push({ id: requestId, result: { turn: { id: turnId } } });
  turn.push(turnStarted('thread-parent', turnId));
  turn.push(parentNote(turnId, `${turnId}-note`));
  return { ...next, events: await reading };
}

// ------------------------------------------------------------------------------------------------
//                Across The Parent's End
// ------------------------------------------------------------------------------------------------

test("a subagent's item the parent turn leaves open stays open, and Codex's own completion closes it in a later turn", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, childItem('item/started', command('inProgress')), parentNote('turn-parent', 'parent-note')]);
  await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent's command started");
  turn.completeParent();
  const closing = await turn.read();
  assert.deepEqual(summary(closing), [
    ['item.completed', 'thread-parent', 'parent-note', 'failed'],
    ['provider.diagnostic', 'thread-child', 'child-command'],
    ['turn.completed', 'thread-parent', undefined],
  ]);

  // The next parent turn ends with the item still open, and says so no second time.
  const next = await nextTurn(turn, 'turn-next', []);
  turn.push(turnCompleted('thread-parent', 'turn-next'));
  assert.deepEqual(summary(await next.read()), [
    ['item.completed', 'thread-parent', 'turn-next-note', 'failed'],
    ['turn.completed', 'thread-parent', undefined],
  ]);

  // Codex's `declined` is the protocol's `canceled`.
  const last = await nextTurn(turn, 'turn-last', [childItem('item/completed', command('declined', { exitCode: null }))], 'agenai-codex-7');
  assert.deepEqual(summary(last.events), [
    ['turn.started', 'thread-parent', undefined],
    ['item.completed', 'thread-child', 'child-command', 'canceled'],
    ['item.started', 'thread-parent', 'turn-last-note'],
  ]);
  turn.push(turnCompleted('thread-parent', 'turn-last'));
  assert.deepEqual((await last.read()).map((event) => event.type), ['item.completed', 'turn.completed']);
});

test("a subagent's messages read while no parent turn runs publish in the next turn, after its start, in Codex's order", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD]);
  turn.completeParent();
  await turn.read();
  turn.push(childItem('item/started', { type: 'agentMessage', id: 'child-late', text: '' }, 'turn-child-2'));
  turn.push(child('item/agentMessage/delta', 'turn-child-2', { itemId: 'child-late', delta: 'Still ' }));

  const next = await nextTurn(turn, 'turn-next', [child('item/agentMessage/delta', 'turn-child-2', { itemId: 'child-late', delta: 'running.' })]);
  assert.deepEqual(summary(next.events), [
    ['turn.started', 'thread-parent', undefined],
    ['item.started', 'thread-child', 'child-late'],
    ['content.delta', 'thread-child', 'child-late'],
    ['content.delta', 'thread-child', 'child-late'],
    ['item.started', 'thread-parent', 'turn-next-note'],
  ]);
  assert.deepEqual(next.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), ['Still ', 'running.']);
});

// ------------------------------------------------------------------------------------------------
//                The Subagent's Results
// ------------------------------------------------------------------------------------------------

test("a finished subagent's collaboration node lists the image the subagent generated", async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'agenai-codex-subagent-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const savedPath = join(root, 'parser.png');
  await writeFile(savedPath, ONE_PIXEL_PNG);
  const turn = await parentTurn(t, [
    SPAWN_CHILD,
    childItem('item/completed', { type: 'imageGeneration', id: 'child-image', status: 'completed', revisedPrompt: 'A parser diagram', savedPath }),
    { method: 'item/completed', params: { threadId: 'thread-parent', turnId: 'turn-parent', item: {
      type: 'collabAgentToolCall', id: 'wait-1', tool: 'wait', status: 'completed', senderThreadId: 'thread-parent',
      receiverThreadIds: ['thread-child'], agentsStates: { 'thread-child': { status: 'completed', message: 'Drew it.' } } } } },
    parentNote('turn-parent', 'parent-note'),
  ]);
  const events = await turn.readUntil(isItemStarted('parent-note'), "the parent's message after the subagent finished");
  const resources = events.flatMap((event) => event.type === 'resource.updated' && event.providerRefs?.conversationId === 'thread-child'
    ? [event.payload.resource] : []);
  assert.deepEqual(resources.map((resource) => resource.status), ['available']);
  assert.equal(events.find((event) => event.type === 'resource.updated')?.providerRefs?.turnId, 'turn-child');
  const node = events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []).at(-1);
  assert.deepEqual([node?.status, node?.resourceIds, node?.artifactIds], [
    'completed', [resources[0]!.resourceId], [resources[0]!.artifactId],
  ]);
});
