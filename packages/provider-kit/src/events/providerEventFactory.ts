// ------------------------------------------------------------------------------------------------
//                providerEventFactory.ts - Neutral observation and private evidence construction
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_VERSION,
  parseAgentEvent,
  type AgentEvent,
  type AgentProviderRefs,
  type AgentSessionId,
  type AgentTurnId,
} from '@agen-ai/agent-protocol';
import {
  createAgentEventOutput,
  createAgentProviderEvidence,
  createAgentProviderRequestContext,
  type AgentProviderEventOutput,
} from '@agen-ai/agent-runtime';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface ProviderEventContext {
  readonly sessionId: AgentSessionId;
  readonly turnId?: AgentTurnId;
}

export interface ProviderRuntimeEventInput {
  readonly type: AgentEvent['type'];
  readonly turnId?: string;
  readonly providerRefs?: AgentProviderRefs;
  readonly payload: unknown;
}

export type ProviderMappedProviderObservation = AgentProviderEventOutput;

export interface CreateProviderRuntimeEventInput {
  readonly context: ProviderEventContext;
  readonly occurredAt: string;
  readonly event: ProviderRuntimeEventInput;
  readonly source?: Readonly<{
    readonly method: string;
    readonly payload: unknown;
  }>;
  readonly providerRequestContext?: unknown;
}

// ------------------------------------------------------------------------------------------------
//                Canonical Construction
// ------------------------------------------------------------------------------------------------

export function createProviderRuntimeEvent(
  input: CreateProviderRuntimeEventInput,
): ProviderMappedProviderObservation {
  const event = parseAgentEvent({
    ...input.event,
    protocolVersion: AGENT_PROTOCOL_VERSION,
    sessionId: input.context.sessionId,
    turnId:
      input.event.turnId === undefined
        ? input.context.turnId
        : input.event.turnId,
    occurredAt: input.occurredAt,
  });
  const evidence = input.source
    ? createAgentProviderEvidence({
        category: event.type === 'request.opened'
          ? 'provider_request'
          : 'provider_event',
        source: input.source.method,
        data: input.source.payload,
      })
    : undefined;
  const requestContext = input.providerRequestContext === undefined
    ? undefined
    : createAgentProviderRequestContext(input.providerRequestContext);
  return createAgentEventOutput(event, {
    ...(evidence === undefined ? {} : { evidence }),
    ...(requestContext === undefined ? {} : { requestContext }),
  });
}
