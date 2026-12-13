// ------------------------------------------------------------------------------------------------
//                subagentTurn.ts - A Codex parent turn with subagent traffic on the scripted app-server - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentApprovalOptionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './codexHarness.js';
import { readEventsUntil, readOutputsEnd, waitUntil } from './providerExecutionReader.js';
import { codexTestConfiguration } from './testConfiguration.js';

// ------------------------------------------------------------------------------------------------
//                Native Fixtures
// ------------------------------------------------------------------------------------------------

export const SPAWN_CHILD: CodexAppServerInboundMessage = { method: 'item/completed', params: {
  threadId: 'thread-parent', turnId: 'turn-parent', completedAtMs: 1, item: {
    type: 'collabAgentToolCall', id: 'spawn-1', tool: 'spawnAgent', status: 'completed', senderThreadId: 'thread-parent',
    receiverThreadIds: ['thread-child'], agentsStates: { 'thread-child': { status: 'running' } }, prompt: 'Run the tests.' } } };
export const CHILD_APPROVAL: CodexAppServerInboundMessage = { id: 'child-approval', method: 'item/commandExecution/requestApproval', params: {
  threadId: 'thread-child', turnId: 'turn-child', itemId: 'child-command', startedAtMs: 2,
  command: 'pnpm test', cwd: '/workspace', availableDecisions: ['accept', 'decline'] } };
export const CHILD_PERMISSIONS: CodexAppServerInboundMessage = { id: 'child-permissions', method: 'item/permissions/requestApproval', params: {
  threadId: 'thread-child', turnId: 'turn-child', itemId: 'child-permissions-tool', cwd: '/workspace', startedAtMs: 3,
  permissions: { network: { enabled: true } } } };
export const CHILD_ELICITATION: CodexAppServerInboundMessage = { id: 'child-elicitation', method: 'mcpServer/elicitation/request', params: {
  threadId: 'thread-child', turnId: 'turn-child', serverName: 'tickets', mode: 'form', message: 'Create the ticket?',
  requestedSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } } } };

export const resolved = (threadId: string, requestId: string): CodexAppServerInboundMessage =>
  ({ method: 'serverRequest/resolved', params: { threadId, requestId } });
export const turnStarted = (threadId: string, turnId: string): CodexAppServerInboundMessage =>
  ({ method: 'turn/started', params: { threadId, turn: { id: turnId, items: [], status: 'inProgress' } } });
export const turnCompleted = (threadId: string, turnId: string): CodexAppServerInboundMessage =>
  ({ method: 'turn/completed', params: { threadId, turn: { id: turnId, items: [], status: 'completed' } } });

/** A notification on the subagent's thread and `turnId`. */
export const child = (method: string, turnId: string, params: CodexJsonObject): CodexAppServerInboundMessage =>
  ({ method, params: { threadId: 'thread-child', turnId, ...params } }) as CodexAppServerInboundMessage;
export const childItem = (method: 'item/started' | 'item/completed', item: CodexJsonObject, turnId = 'turn-child') =>
  child(method, turnId, { item });
export const childTurnEnd = (turnId: string, status: string): CodexAppServerInboundMessage =>
  ({ method: 'turn/completed', params: { threadId: 'thread-child', turn: { id: turnId, items: [], status, error: null } } });

/** A main-thread message Codex sends after the traffic under test, so a read can stop at a point every outcome reaches. */
export const parentNote = (turnId: string, itemId: string): CodexAppServerInboundMessage =>
  ({ method: 'item/started', params: { threadId: 'thread-parent', turnId, item: { id: itemId, type: 'agentMessage', text: '' } } });
export const isItemStarted = (itemId: string) => (event: AgentEvent) =>
  event.type === 'item.started' && event.providerRefs?.itemId === itemId;

const isPause = (event: AgentEvent) => event.type === 'turn.completed'
  || (event.type === 'turn.state_changed' && event.payload.state === 'waiting_for_request');

// ------------------------------------------------------------------------------------------------
//                Parent Turn
// ------------------------------------------------------------------------------------------------

/** A Codex session whose first turn is already running with `script` queued behind its start. */
export async function parentTurn(t: TestContext, script: readonly CodexAppServerInboundMessage[]) {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-parent' } } },
    { id: 'agenai-codex-5', result: { turn: { id: 'turn-parent' } } },
    turnStarted('thread-parent', 'turn-parent'),
    ...script,
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-subagent-request-session',
    configuration: codexTestConfiguration('codex-subagent-request-configuration'),
  }));
  const start = (name: string) => {
    const execution = session.startTurn({
      turnId: parseAgentTurnId(name), interactionMode: 'default', parts: [{ type: 'text', text: 'Delegate.' }],
    });
    /** Events through the next wait for a request or the turn's end. */
    const read = async () => {
      const events = await readEventsUntil(execution.outputs, isPause, 'the turn to wait for a request or complete');
      if (events.at(-1)?.type === 'turn.completed') await readOutputsEnd(execution.outputs);
      return events;
    };
    const readUntil = (stop: (event: AgentEvent) => boolean, expected: string) => readEventsUntil(execution.outputs, stop, expected);
    return { execution, read, readUntil };
  };
  const answers = () => codex.sentMessages.filter((message) => 'result' in message || 'error' in message);
  const completeParent = () => codex.push(turnCompleted('thread-parent', 'turn-parent'));
  return { ...start('codex-subagent-request-turn'), start, session, codex, answers, completeParent, push: codex.push };
}

export const opened = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'request.opened');
export const openedRequestIds = (events: readonly AgentEvent[]) => opened(events).map((event) => event.providerRefs?.requestId);

export async function answer(execution: AgentProviderTurnExecution, event: AgentEvent | undefined, optionId = 'accept') {
  assert.ok(event?.type === 'request.opened' && event.payload.request.requestKind === 'approval');
  assert.deepEqual(await execution.resolveRequest({ resolution: {
    requestKind: 'approval', requestId: event.payload.request.requestId, disposition: 'selected',
    optionId: parseAgentApprovalOptionId(optionId),
  } }), { status: 'delivered' });
}

/** The provider's request `method` (with JSON-RPC `id`, if given), once it was written: Codex answers only after that. */
export async function sentRequest(codex: ScriptedCodexProcess, method: string, id?: string) {
  const find = () => codex.sentMessages.find((message) => 'method' in message && message.method === method && 'id' in message
    && (id === undefined || message.id === id));
  await waitUntil(() => find() !== undefined, () => `Codex to receive ${method}; it received ${JSON.stringify(codex.sentMessages.map((message) =>
    'method' in message ? `${message.method}#${'id' in message ? message.id : ''}` : `reply#${message.id}`))}`);
  const sent = find()!;
  assert.ok('id' in sent);
  return sent;
}
