// ------------------------------------------------------------------------------------------------
//                grokBuildRequestTestSupport.ts - Drain the sole reader and answer scripted requests
// ------------------------------------------------------------------------------------------------

import { parseAgentApprovalOptionId, type AgentRequest, type AgentRequestResolution, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';
import type { GrokBuildPeerMessage, GrokBuildPeerTurn } from '@agen-ai/provider-grok-build/testing';

type Answer = (request: AgentRequest) => AgentRequestResolution | null;

export async function drain(execution: AgentProviderTurnExecution, answer: Answer): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const output of execution.outputs as AsyncIterable<AgentProviderOutput>) {
    if (output.kind === 'artifact') {
      const body = output.candidate.source.kind === 'bytes' ? Buffer.from(output.candidate.source.bytes).toString('utf8') : undefined;
      events.push({ type: 'artifact.candidate', payload: { ...output.candidate.descriptor, body } } as never);
    }
    if (output.kind !== 'event') continue;
    events.push(output.event);
    if (output.event.type === 'request.opened') {
      const resolution = answer(output.event.payload.request);
      if (resolution) void execution.resolveRequest({ resolution });
    }
  }
  return events;
}

export function select(request: AgentRequest, optionId: string): AgentRequestResolution {
  return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(optionId) };
}

export function grokAnswers(received: readonly GrokBuildPeerMessage[]) {
  return received.filter((message) => message.method === undefined && (message.result !== undefined || message.error !== undefined))
    .map((message) => message.result ?? message.error);
}

export const done = (turn: GrokBuildPeerTurn) => ({ stopReason: 'end_turn', _meta: { promptId: turn.promptId } });
