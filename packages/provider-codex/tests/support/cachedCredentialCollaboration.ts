import assert from 'node:assert/strict';

import { parseAgentTurnId, type AgentCollaborationNode, type AgentEvent, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { type CodexAppServerInboundMessage, type CodexJsonObject } from '../../src/node/protocol.js';
import { LATE, NATIVE, approval, command } from './credentialLateNamed.js';
import { AT, piece, scriptedTurn } from './displayScriptedTurns.js';
import { CANCEL_REQUEST, type RequestAnswer } from './plantedTurns.js';
import { readProviderOutputs } from './providerExecutionReader.js';
import { turnCompleted } from './subagentTurn.js';

export const CHILD = 'thread-child-cached';
export const collab = (id: string, tool: string, states: CodexJsonObject, extra: CodexJsonObject = {}) => piece('item/completed', { item: {
  type: 'collabAgentToolCall', id, tool, status: 'completed', senderThreadId: AT.threadId, receiverThreadIds: [CHILD], agentsStates: states, ...extra,
} });
export const child = (method: string, params: CodexJsonObject): CodexAppServerInboundMessage => ({ method, params: { threadId: CHILD, turnId: 'turn-child-cached', ...params } });
export const FIRST_OPTION: RequestAnswer = (request) => (request.requestKind === 'approval'
  ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId }
  : CANCEL_REQUEST(request)) as AgentRequestResolution;

export const collaborationNodes = (events: readonly AgentEvent[]): AgentCollaborationNode[] =>
  events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []);

export async function inspectNode(session: AgentProviderSession, node: AgentCollaborationNode) {
  assert.equal(session.collaboration.kind, 'supported');
  return session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: node.collaborationId } });
}

export function startCachedTurn(session: AgentProviderSession, prompt: string) {
  return session.startTurn({
    turnId: parseAgentTurnId(`cached-${prompt}`), interactionMode: 'default', parts: [{ type: 'text', text: prompt }],
  });
}

export async function readCachedEvents(
  outputs: ReturnType<typeof startCachedTurn>['outputs'], observe?: (event: AgentEvent) => Promise<void>,
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const output of readProviderOutputs(outputs)) {
    if (output.kind !== 'event') continue;
    events.push(output.event);
    await observe?.(output.event);
  }
  return events;
}

export function publishedCollaboration(title: string, progress = `Done ${LATE}`) {
  return {
    ...scriptedTurn([
      piece('thread/started', { threadId: CHILD, thread: { id: CHILD, agentNickname: title } }),
      collab('spawn-cached', 'spawnAgent', { [CHILD]: { status: 'running' } }, { prompt: NATIVE }),
      piece('item/started', { item: command('command-cached', 'pnpm test') }),
    ], false),
    approval: approval('approval-cached', 'command-cached', 'Run the tests?'),
    afterApproval: [collab('wait-cached', 'wait', { [CHILD]: { status: 'completed', message: progress } }), turnCompleted(AT.threadId, AT.turnId)],
  };
}
