// ------------------------------------------------------------------------------------------------
//                mapperContext.ts - Grok context usage, token usage and compaction normalization
// ------------------------------------------------------------------------------------------------

import { grokBuildReferenceId } from './credentials.js';
import { createHash } from 'node:crypto';

import { parseAgentItemId } from '@agen-ai/agent-protocol';

import { serializeCanonicalJson } from '@agen-ai/provider-kit/node';
import { grokBuildListedModel } from './effectiveSettings.js';
import {
  createGrokBuildRuntimeEvent,
  grokBuildProviderRefs,
} from './mapperEvent.js';
import type {
  GrokBuildMappedUpdate,
  GrokBuildTurnMappingContext,
  GrokBuildTurnMappingState,
} from './mapperTypes.js';
import type { GrokBuildTurnUsageTotals } from './usage.js';

// ------------------------------------------------------------------------------------------------
//                Native Counters
// ------------------------------------------------------------------------------------------------

const GROK_BUILD_COMPACTIONS_PER_TURN_MAX = 16;

function counter(value: unknown): number {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}

function sum(...values: readonly number[]): number | undefined {
  const total = values.reduce((left, right) => left + right, 0);
  return Number.isSafeInteger(total) ? total : undefined;
}

/** The context window of the model the session is on, from Grok's own model metadata. */
function contextWindow(state: GrokBuildTurnMappingState): number | undefined {
  const observations = state.observations;
  return grokBuildListedModel(observations?.settings(), observations?.sessionState().model)?.contextWindowTokens;
}

/** `response_completed` reports disjoint prompt buckets for the latest model call; reasoning is an output subset. */
export function grokBuildResponseUsedTokens(update: Readonly<Record<string, unknown>>): number | null {
  const usage = update.usage;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const values = usage as Readonly<Record<string, unknown>>;
  return sum(
    counter(values.input_tokens),
    counter(values.cache_read_input_tokens),
    counter(values.cache_creation_input_tokens),
    counter(values.output_tokens),
  ) ?? null;
}

interface TurnUsage {
  readonly promptId: string;
  readonly signature: string;
  readonly totals: GrokBuildTurnUsageTotals;
}

function turnUsage(promptId: string, update: Readonly<Record<string, unknown>>): TurnUsage | null {
  const usage = update.usage;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const values = usage as Readonly<Record<string, unknown>>;
  const modelUsage = values.modelUsage;
  const entries = modelUsage !== null && typeof modelUsage === 'object' && !Array.isArray(modelUsage)
    ? Object.entries(modelUsage) : [];
  const models = entries.flatMap(([model, counters]) => model.length > 0 && model.length <= 160
    && counters !== null && typeof counters === 'object' && !Array.isArray(counters) ? [model] : [])
    .sort();
  const totals: GrokBuildTurnUsageTotals = Object.freeze({
    inputTokens: counter(values.inputTokens),
    cachedReadTokens: counter(values.cachedReadTokens),
    cacheCreationTokens: counter(values.cacheCreationTokens),
    outputTokens: counter(values.outputTokens),
    reasoningTokens: counter(values.reasoningTokens),
    modelCalls: counter(values.modelCalls),
    models: Object.freeze(models),
  });
  const signature = createHash('sha256').update(serializeCanonicalJson({ ...totals, models: [...models] })).digest('hex');
  return { promptId, signature, totals };
}

// ------------------------------------------------------------------------------------------------
//                Neutral Context Events
// ------------------------------------------------------------------------------------------------

/**
 * Consumption comes from `turn_completed` alone, for this turn's prompt and for prompts Grok starts itself;
 * occupancy comes from the latest `response_completed` of this turn.
 */
export function mapGrokBuildTurnUsage(input: {
  readonly promptId: string;
  readonly ownPrompt: boolean;
  readonly update: Readonly<Record<string, unknown>>;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
}): GrokBuildMappedUpdate {
  const usage = turnUsage(input.promptId, input.update);
  if (!usage) return { events: [] };
  if (input.ownPrompt) {
    if (input.state.usageObservation) return { events: [] };
    input.state.usageObservation = Object.freeze({ promptId: usage.promptId, signature: usage.signature });
  } else if (input.state.tokenUsage?.has(usage.promptId)) {
    return { events: [] };
  }
  const source = {
    method: '_x.ai/session_notification',
    payload: { sessionUpdate: 'turn_completed', promptId: grokBuildReferenceId('prompt', usage.promptId) },
  };
  const providerRefs = grokBuildProviderRefs(input.context);
  const events = [];
  const usedTokens = input.ownPrompt ? input.state.latestResponseUsedTokens : null;
  const maxTokens = contextWindow(input.state);
  if (usedTokens !== null && maxTokens !== undefined && usedTokens <= maxTokens) {
    input.state.contextUsage.lastUsedTokens = usedTokens;
    input.state.contextUsage.allowNextUsageDecrease = false;
    events.push(createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'context.usage.updated',
      providerRefs,
      payload: { measurementScope: 'materialization', usedTokens, maxTokens },
    }));
  }
  if (input.state.tokenUsage) {
    events.push(createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
      type: 'usage.observed',
      providerRefs,
      payload: input.state.tokenUsage.observe(usage.promptId, usage.totals),
    }));
  }
  return { events };
}

function compactionItemId(turnId: string, ordinal: number) {
  const turnHash = createHash('sha256').update(turnId, 'utf8').digest('hex').slice(0, 32);
  return parseAgentItemId(`context-compaction:${turnHash}:${ordinal}`);
}

export function mapGrokBuildCompactionCompleted(input: {
  readonly update: Readonly<Record<string, unknown>>;
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
}): GrokBuildMappedUpdate {
  if (input.state.compactionOrdinal >= GROK_BUILD_COMPACTIONS_PER_TURN_MAX) return { events: [] };
  const beforeTokens = counter(input.update.tokens_before);
  const afterTokens = Math.min(counter(input.update.tokens_after), beforeTokens);
  const ordinal = input.state.compactionOrdinal + 1;
  const itemId = compactionItemId(input.context.turnId, ordinal);
  input.state.compactionOrdinal = ordinal;
  input.state.contextUsage.lastUsedTokens = afterTokens;
  input.state.contextUsage.allowNextUsageDecrease = true;
  const providerRefs = grokBuildProviderRefs(input.context, itemId);
  const source = {
    method: '_x.ai/session_notification',
    payload: { sessionUpdate: 'auto_compact_completed', beforeTokens, afterTokens },
  };
  return {
    events: [
      createGrokBuildRuntimeEvent(input.context, input.occurredAt, source, {
        type: 'item.completed',
        providerRefs,
        payload: {
          itemId,
          itemKind: 'context_compaction',
          status: 'completed',
          title: 'Context compacted',
          details: {
            trigger: input.context.manualCompactionRequested ? 'manual' : 'automatic',
            beforeTokens,
            afterTokens,
          },
        },
      }),
    ],
  };
}
