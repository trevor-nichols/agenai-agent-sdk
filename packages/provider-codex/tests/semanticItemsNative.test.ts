// ------------------------------------------------------------------------------------------------
//                semanticItemsNative.test.ts - Codex web, tool, hook, image and subagent item semantics - Dependencies: mapper, collaboration
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { createCodexCollaborationGraph } from '../src/node/collaboration.js';
import { mapCodexAppServerMessage } from '../src/node/mapper.js';
import type { CodexRuntimeMappingContext } from '../src/node/mapperTypes.js';
import type { CodexJsonObject } from '../src/node/protocol.js';
import { completedCodexItem } from './support/codexMapping.js';

const CONTEXT: CodexRuntimeMappingContext = {
  sessionId: parseAgentSessionId('codex-semantic-session'),
  turnId: parseAgentTurnId('codex-semantic-turn'),
  providerThreadId: 'codex-thread',
  occurredAt: '2026-08-08T12:00:00.000Z',
  workingDirectory: '/srv/agenai/workspace',
};

const completedItem = (type: string, fields: Readonly<Record<string, unknown>> = {}) => completedCodexItem(CONTEXT, type, fields);

test('Codex web and image items retain only safe portable presentation details', () => {
  const web = completedItem('webSearch', {
    query: 'portable semantic rendering',
    action: { type: 'openPage', url: 'https://private.example/internal' },
    results: [{ body: 'private result body' }],
  });
  assert.equal(web.itemKind, 'web_search');
  if (web.itemKind !== 'web_search') return;
  assert.deepEqual(web.details, {
    querySummary: 'portable semantic rendering',
    actionSummary: 'Open a search result',
  });
  assert.doesNotMatch(JSON.stringify(web), /private\.example|private result/u);

  const image = completedItem('imageView', { path: '/srv/agenai/workspace/assets/result.png' });
  assert.equal(image.itemKind, 'image_view');
  if (image.itemKind !== 'image_view') return;
  assert.deepEqual(image.details, { filePath: 'assets/result.png' });
});

test('Codex native tool, hook, image and future items map to canonical items', () => {
  const mcp = completedItem('mcpToolCall', {
    server: 'docs', tool: 'search', arguments: { query: 'x' }, durationMs: 12,
    result: { content: [{ type: 'text', text: 'private result' }] },
  });
  assert.equal(mcp.itemKind, 'mcp_tool_call');
  assert.deepEqual(mcp.details, { serverName: 'docs', toolName: 'search', durationMs: 12 });
  const details = (type: string, fields: Readonly<Record<string, unknown>>) => {
    const item = completedItem(type, fields);
    return 'details' in item ? item.details : undefined;
  };
  assert.deepEqual(details('dynamicToolCall', {
    namespace: 'browser', tool: 'open', arguments: {}, success: true, durationMs: 3,
  }), { toolName: 'browser.open', durationMs: 3, success: true });
  assert.deepEqual(details('sleep', { durationMs: 1_000 }), { toolName: 'sleep', durationMs: 1_000 });
  assert.deepEqual(details('hookPrompt', { fragments: [{ hookRunId: 'run-1', text: 'Check the plan.' }] }),
    { actionSummary: 'Hook prompt' });
  assert.deepEqual(details('imageGeneration', { revisedPrompt: 'A red circle', savedPath: '/workspace/a.png' }),
    { toolName: 'image_generation', actionSummary: 'A red circle' });
  const collab = completedItem('collabAgentToolCall', {
    tool: 'spawnAgent', senderThreadId: 'codex-thread', receiverThreadIds: ['child'], agentsStates: {},
  });
  assert.equal(collab.itemKind, 'collaboration_tool_call');
  assert.deepEqual(collab.details, { toolName: 'spawnAgent', actionSummary: 'Start a subagent' });
  assert.equal(completedItem('functionCallOutput').itemKind, 'unknown');
  const future = mapCodexAppServerMessage({ method: 'item/completed', params: {
    threadId: CONTEXT.providerThreadId, turnId: 'codex-turn', item: { id: 'item-future', type: 'futureItem', status: 'completed' },
  } }, CONTEXT).events.map(({ event }) => event);
  // Nothing a kind this provider does not know carries is known success, so it stays open.
  assert.deepEqual(future.map((event) => event.type === 'item.updated' ? [event.payload.itemKind, event.payload.status] : event.type),
    [['unknown', 'unknown']]);
  assert.deepEqual(details('webSearch', { query: 'q', action: { type: 'futureAction' } }),
    { querySummary: 'q' });
});

test('Codex subagent activity is collaboration state, not a transcript item', () => {
  const mapped = mapCodexAppServerMessage({
    method: 'item/completed',
    params: {
      threadId: 'codex-thread',
      turnId: 'codex-turn',
      item: { id: 'activity-1', type: 'subAgentActivity', kind: 'started', agentThreadId: 'child', agentPath: 'worker' },
    },
  }, CONTEXT);
  assert.deepEqual(mapped.events, []);
});

test('Codex subagent shutdown closes the collaboration node and later activity never reopens it', () => {
  const graph = createCodexCollaborationGraph();
  const observe = (item: CodexJsonObject, occurredAt: string) =>
    graph.observe({ item, providerThreadId: 'codex-thread', itemThreadId: 'codex-thread', occurredAt });
  const spawn = { type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: 'codex-thread', receiverThreadIds: ['child'] };
  const [started] = observe({ ...spawn, agentsStates: { child: { status: 'running' } } }, '2026-08-08T12:00:00.000Z');
  assert.equal(started?.status, 'running');
  const [closed] = observe({ type: 'collabAgentToolCall', tool: 'closeAgent', senderThreadId: 'codex-thread',
    receiverThreadIds: ['child'], agentsStates: { child: { status: 'shutdown' } } }, '2026-08-08T12:00:00.000Z');
  assert.equal(closed?.status, 'canceled');
  assert.deepEqual(closed?.outcome, { kind: 'canceled', reason: 'shutdown' });
  assert.ok(closed?.closedAt && Date.parse(closed.updatedAt) > Date.parse(started!.updatedAt));
  assert.deepEqual(observe({ type: 'subAgentActivity', kind: 'interacted', agentThreadId: 'child' }, '2026-08-08T12:01:00.000Z'), []);
});

test("a subagent reported before its sender's spawn becomes that sender's child once the sender is reported", () => {
  const graph = createCodexCollaborationGraph();
  const observe = (item: CodexJsonObject, itemThreadId: string) =>
    graph.observe({ item, providerThreadId: 'codex-thread', itemThreadId, occurredAt: '2026-08-08T12:00:00.000Z' });
  const spawnAgent = (sender: string, receiver: string) => ({ type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: sender,
    receiverThreadIds: [receiver], agentsStates: { [receiver]: { status: 'running' } }, prompt: `Work for ${receiver}.` });
  assert.deepEqual(observe(spawnAgent('child', 'grandchild'), 'child'), []);
  assert.deepEqual(observe({ type: 'subAgentActivity', kind: 'completed', agentThreadId: 'grandchild' }, 'child'), []);

  const [child, grandchild] = observe(spawnAgent('codex-thread', 'child'), 'codex-thread');
  assert.equal(child?.parentCollaborationId, undefined);
  assert.equal(grandchild?.parentCollaborationId, child?.collaborationId);
  assert.equal(grandchild?.rootCollaborationId, child?.collaborationId);
  assert.deepEqual([grandchild?.objective, grandchild?.status], ['Work for grandchild.', 'completed']);
});
