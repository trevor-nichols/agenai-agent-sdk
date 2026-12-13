// ------------------------------------------------------------------------------------------------
//                mapper.ts - Grok ACP and xAI session updates as canonical turn events
// ------------------------------------------------------------------------------------------------

import { mapGrokBuildContentUpdate } from "./mapperContent.js";
import { mapGrokBuildPlanUpdate } from "./mapperPlan.js";
import {
  grokBuildResponseUsedTokens,
  mapGrokBuildCompactionCompleted,
  mapGrokBuildTurnUsage,
} from './mapperContext.js';
import { createGrokBuildRuntimeEvent, grokBuildProviderRefs } from './mapperEvent.js';
import { mapGrokBuildToolUpdate } from "./mapperTools.js";
import type {
  GrokBuildMappedUpdate,
  GrokBuildTurnMappingContext,
  GrokBuildTurnMappingState,
} from "./mapperTypes.js";
import type { GrokBuildTurnNotification } from "./turnRouter.js";

// ------------------------------------------------------------------------------------------------
//                Shapes
// ------------------------------------------------------------------------------------------------

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : {};
}

function promptIdOf(params: Readonly<Record<string, unknown>>, update: Readonly<Record<string, unknown>>): string | undefined {
  const value = update.prompt_id ?? update.promptId ?? record(params._meta).promptId ?? record(update._meta).promptId;
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

export function isGrokBuildPromptEnd(notification: GrokBuildTurnNotification, context: GrokBuildTurnMappingContext): boolean {
  const params = record(notification.params);
  if (params.sessionId !== context.providerThreadId) return false;
  const complete = notification.method === '_x.ai/session/prompt_complete';
  const update = complete ? params : record(params.update);
  return (complete || update.sessionUpdate === 'turn_completed') && promptIdOf(params, update) === context.providerTurnId;
}

function recordTerminal(state: GrokBuildTurnMappingState, promptId: string, stopReason: unknown): void {
  if (state.terminalExtension || typeof stopReason !== 'string' || stopReason.length > 128) return;
  state.terminalExtension = Object.freeze({ promptId, stopReason });
}

function mapSubagentUpdate(input: {
  readonly update: Readonly<Record<string, unknown>>;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly method: string;
}): GrokBuildMappedUpdate {
  const graph = input.state.observations?.collaboration;
  if (!graph) return { events: [] };
  const source = { method: input.method, payload: { sessionUpdate: input.update.sessionUpdate } };
  return {
    events: graph.observe({ update: input.update, occurredAt: input.occurredAt }).map((node) =>
      createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
        type: 'collaboration.updated',
        providerRefs: grokBuildProviderRefs(input.context),
        payload: { node },
      })),
  };
}

// ------------------------------------------------------------------------------------------------
//                Dispatch
// ------------------------------------------------------------------------------------------------

/**
 * Only the main session's updates reach a turn. Updates of a prompt Grok starts itself (a background wake)
 * carry its own prompt id: their content and tools are not this turn's, but their usage still counts.
 * Update kinds this adapter does not map are ignored, so a newer Grok never fails a turn by adding one.
 */
export function mapGrokBuildTurnNotification(input: {
  readonly notification: GrokBuildTurnNotification;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
}): GrokBuildMappedUpdate {
  const { method } = input.notification;
  const params = record(input.notification.params);
  const update = method === '_x.ai/session/prompt_complete' ? params : record(params.update);
  if (record(params._meta).isReplay === true || record(update._meta).isReplay === true) return { events: [] };
  if (update.sessionUpdate === 'subagent_spawned' || update.sessionUpdate === 'subagent_progress'
    || update.sessionUpdate === 'subagent_finished') {
    return mapSubagentUpdate({ ...input, update, method });
  }
  if (params.sessionId !== input.context.providerThreadId) return { events: [] };
  const promptId = promptIdOf(params, update);
  const ownPrompt = promptId === undefined || promptId === input.context.providerTurnId;
  const mapping = { ...input, update, method };

  if (method === '_x.ai/session/prompt_complete') {
    if (ownPrompt && promptId !== undefined) recordTerminal(input.state, promptId, update.stopReason);
    return { events: [] };
  }
  if (update.sessionUpdate === 'turn_completed') {
    if (promptId === undefined) return { events: [] };
    if (ownPrompt) recordTerminal(input.state, promptId, update.stop_reason ?? update.stopReason);
    return input.state.terminal && ownPrompt
      ? { events: [] }
      : mapGrokBuildTurnUsage({ ...mapping, promptId, ownPrompt });
  }
  if (!ownPrompt || input.state.terminal) return { events: [] };
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return mapGrokBuildContentUpdate(mapping);
    case 'plan':
      return mapGrokBuildPlanUpdate(mapping);
    case 'tool_call':
    case 'tool_call_update':
      return mapGrokBuildToolUpdate(mapping);
    case 'response_completed':
      input.state.latestResponseUsedTokens = grokBuildResponseUsedTokens(update) ?? input.state.latestResponseUsedTokens;
      return { events: [] };
    case 'auto_compact_completed':
      return mapGrokBuildCompactionCompleted(mapping);
    default:
      return { events: [] };
  }
}
