// ------------------------------------------------------------------------------------------------
//                mapperLifecycle.ts - Grok Build turn start, terminal, and failure mapping
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue } from '@agen-ai/acp-transport';
import type { AgentError, AgentProviderHistoryAnchor } from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';

import { completeGrokBuildContent } from './mapperContent.js';
import { grokBuildCredentialText } from './credentials.js';
import {
  createGrokBuildRuntimeEvent,
  grokBuildProviderRefs,
} from './mapperEvent.js';
import { grokBuildRecord } from './mapperPayloads.js';
import { completeGrokBuildTools } from './mapperTools.js';
import { grokBuildTurnFailure } from './turnErrors.js';
import type {
  GrokBuildTurnMappingContext,
  GrokBuildTurnMappingState,
} from './mapperTypes.js';

// ------------------------------------------------------------------------------------------------
//                Start
// ------------------------------------------------------------------------------------------------

export function createGrokBuildTurnStartEvents(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly occurredAt: string;
  readonly inputSummary: string;
}): AgentProviderEventOutput[] {
  const providerRefs = grokBuildProviderRefs(input.context);
  return [
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'turn.started',
      providerRefs,
      payload: { message: grokBuildCredentialText(input.inputSummary).slice(0, 2_000) },
    }),
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'turn.state_changed',
      providerRefs,
      payload: { state: 'running' },
    }),
  ];
}

// ------------------------------------------------------------------------------------------------
//                Exact Completion Response
// ------------------------------------------------------------------------------------------------

const KNOWN_STOP_REASONS = new Set<unknown>(['end_turn', 'cancelled', 'max_tokens', 'max_turn_requests', 'refusal']);

export function validateGrokBuildPromptResponse(input: {
  readonly value: AcpJsonValue;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
}): Readonly<{ stopReason: string; promptId: string }> {
  const response = grokBuildRecord(input.value, 'grok_build_prompt_response_invalid');
  const meta = response._meta !== null && typeof response._meta === 'object' && !Array.isArray(response._meta)
    ? response._meta as Readonly<Record<string, unknown>>
    : {};
  const stopReason = KNOWN_STOP_REASONS.has(response.stopReason) ? String(response.stopReason) : 'unknown';
  const promptId = typeof meta.promptId === 'string' && meta.promptId.length > 0
    ? meta.promptId
    : input.state.terminalExtension?.promptId ?? input.context.providerTurnId;
  input.state.providerPromptId = promptId;
  return Object.freeze({ stopReason, promptId });
}

/** A tool Grok never reported finished in this turn closes as canceled when the turn ends. */
export function completeGrokBuildTurn(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly stopReason: string;
  readonly historyAnchor?: AgentProviderHistoryAnchor;
}): AgentProviderEventOutput[] {
  if (input.state.terminal) return [];
  if (input.stopReason === 'unknown') {
    return failGrokBuildTurn({ ...input, reasonCode: 'grok_build_prompt_stop_unknown' });
  }
  const canceled = input.stopReason === 'cancelled';
  input.state.terminal = canceled ? 'canceled' : 'completed';
  const status = canceled ? ('canceled' as const) : ('completed' as const);
  return [
    ...completeGrokBuildContent({ ...input, status }),
    ...completeGrokBuildTools({ ...input, status: 'canceled' }),
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'turn.completed',
      providerRefs: { ...grokBuildProviderRefs(input.context),
        ...(input.historyAnchor === undefined ? {} : { historyAnchor: input.historyAnchor }) },
      payload: {
        outcome: canceled ? 'canceled' : 'completed',
        structuredOutput: { kind: 'not_requested' },
        ...(input.stopReason === 'end_turn'
          ? {}
          : { reason: input.stopReason }),
      },
    }),
  ];
}

// ------------------------------------------------------------------------------------------------
//                Failure And Cancellation
// ------------------------------------------------------------------------------------------------

export function failGrokBuildTurn(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly reasonCode: string;
  readonly failure?: AgentError;
}): AgentProviderEventOutput[] {
  if (input.state.terminal) return [];
  input.state.terminal = 'failed';
  const error = input.failure ?? grokBuildTurnFailure(input.reasonCode);
  return [
    ...completeGrokBuildContent({ ...input, status: 'failed' }),
    ...completeGrokBuildTools({ ...input, status: 'failed' }),
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'runtime.error',
      providerRefs: grokBuildProviderRefs(input.context),
      payload: {
        error,
      },
    }),
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'turn.completed',
      providerRefs: grokBuildProviderRefs(input.context),
      payload: {
        outcome: 'failed',
        structuredOutput: { kind: 'not_requested' },
        error,
      },
    }),
  ];
}

export function cancelGrokBuildTurnEvents(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly reason: string;
}): AgentProviderEventOutput[] {
  if (input.state.terminal) return [];
  input.state.terminal = 'canceled';
  return [
    ...completeGrokBuildContent({ ...input, status: 'canceled' }),
    ...completeGrokBuildTools({ ...input, status: 'canceled' }),
    createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'turn.completed',
      providerRefs: grokBuildProviderRefs(input.context),
      payload: { outcome: 'canceled', structuredOutput: { kind: 'not_requested' }, reason: input.reason.slice(0, 2_000) },
    }),
  ];
}
