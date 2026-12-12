// ------------------------------------------------------------------------------------------------
//                subagentStates.test.ts - Codex's subagent states and spawns through the public driver - Dependencies: subagentTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentCollaborationNode, AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { parentTurn, turnCompleted } from './support/subagentTurn.js';

// ------------------------------------------------------------------------------------------------
//                Native Fixtures
// ------------------------------------------------------------------------------------------------

const WORKERS = ['thread-errored', 'thread-missing', 'thread-interrupted', 'thread-stopped'];

const collabItem = (id: string, tool: string, agentsStates: CodexJsonObject): CodexAppServerInboundMessage => ({
  method: 'item/completed', params: { threadId: 'thread-parent', turnId: 'turn-parent', item: {
    type: 'collabAgentToolCall', id, tool, status: 'completed', senderThreadId: 'thread-parent',
    receiverThreadIds: Object.keys(agentsStates), agentsStates, prompt: 'Split the work.' } },
});

const failed = (message: string) => ({
  kind: 'failed',
  error: { code: 'codex_subagent_failed', message, category: 'provider', recovery: { kind: 'none' } },
});

function latestNodes(events: readonly AgentEvent[]): Map<string, AgentCollaborationNode> {
  const nodes = new Map<string, AgentCollaborationNode>();
  for (const event of events) {
    if (event.type === 'collaboration.updated') nodes.set(event.payload.node.title, event.payload.node);
  }
  return nodes;
}

// ------------------------------------------------------------------------------------------------
//                Terminal States
// ------------------------------------------------------------------------------------------------

test('a Codex subagent that errored or is not found fails, and an interrupted one is canceled but stays open', async (t) => {
  const turn = await parentTurn(t, [
    collabItem('spawn-workers', 'spawnAgent', Object.fromEntries(WORKERS.map((thread) => [thread, { status: 'running' }]))),
    collabItem('wait-workers', 'wait', {
      'thread-errored': { status: 'errored', message: 'The test runner crashed.' },
      'thread-missing': { status: 'notFound' },
      'thread-interrupted': { status: 'interrupted' },
    }),
    { method: 'item/completed', params: { threadId: 'thread-parent', turnId: 'turn-parent', item: {
      type: 'subAgentActivity', id: 'stopped', kind: 'interrupted', agentThreadId: 'thread-stopped', agentPath: 'worker' } } },
    turnCompleted('thread-parent', 'turn-parent'),
  ]);
  const nodes = latestNodes(await turn.read());
  const state = (title: string) => {
    const node = nodes.get(title);
    assert.ok(node, `${title} was reported`);
    return { status: node.status, outcome: node.outcome, terminal: node.terminalAt !== undefined, closed: node.closedAt !== undefined };
  };

  assert.deepEqual(state('Codex subagent 1'), { status: 'failed', outcome: failed('The test runner crashed.'), terminal: true, closed: false });
  assert.equal(nodes.get('Codex subagent 1')?.progress, 'The test runner crashed.');
  assert.deepEqual(state('Codex subagent 2'),
    { status: 'failed', outcome: failed('The Codex subagent reported an error.'), terminal: true, closed: false });
  // Codex's `interrupted` does not say who stopped the subagent.
  const interrupted = { status: 'canceled', outcome: { kind: 'canceled', reason: 'other' }, terminal: true, closed: false };
  assert.deepEqual(state('Codex subagent 3'), interrupted);
  assert.deepEqual(state('Codex subagent 4'), interrupted);
});

test('a collaboration tool this provider does not know still reports the subagents it started, with Codex\'s prompt as their objective', async (t) => {
  const turn = await parentTurn(t, [
    collabItem('spawn-newer', 'syntheticNewerSpawn', { 'thread-newer': { status: 'running' } }),
    turnCompleted('thread-parent', 'turn-parent'),
  ]);
  const node = latestNodes(await turn.read()).get('Codex subagent 1');

  assert.deepEqual({ objective: node?.objective, status: node?.status }, { objective: 'Split the work.', status: 'running' });
});
