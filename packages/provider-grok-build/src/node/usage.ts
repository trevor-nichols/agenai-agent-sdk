// ------------------------------------------------------------------------------------------------
//                usage.ts - Grok Build materialization token usage - agent-protocol usage
// ------------------------------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';

import {
  AGENT_TOKEN_USAGE_GAP_REASONS,
  parseAgentProviderKey,
  safeParseAgentTokenUsageObservation,
  type AgentTokenCount,
  type AgentTokenUsageGapReason,
  type AgentTokenUsageObservation,
} from '@agen-ai/agent-protocol';
import { throwAgentProviderContractError } from '@agen-ai/agent-runtime';
import { AGENT_TOKEN_USAGE_LEDGER_LIMITS } from '@agen-ai/agent-runtime/usage';

import { GROK_BUILD_MATERIALIZATION_USAGE_VIEW } from '../usageCapability.js';
import { containsGrokBuildSensitiveText } from './mapperPayloads.js';

// ------------------------------------------------------------------------------------------------
//                Capability
// ------------------------------------------------------------------------------------------------

const PROVIDER_KEY = parseAgentProviderKey('grok_build');

// ------------------------------------------------------------------------------------------------
//                Materialization Series
// ------------------------------------------------------------------------------------------------

/** Validated `turn_completed` totals; `numTurns` counts native loop iterations and never becomes `turns`. */
export interface GrokBuildTurnUsageTotals {
  readonly inputTokens: number;
  readonly cachedReadTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly modelCalls: number;
  /** Grok's `modelUsage` keys for the prompt. */
  readonly models: readonly string[];
}

export interface GrokBuildTokenUsage {
  readonly has: (promptId: string) => boolean;
  readonly observe: (promptId: string, totals: GrokBuildTurnUsageTotals) => AgentTokenUsageObservation;
  readonly checkpoint: (reason: 'not_reported' | 'native_result_incomplete' | 'observation_interrupted') => AgentTokenUsageObservation;
}

type Gap = AgentTokenUsageGapReason;
const UNSUPPORTED = Object.freeze({ kind: 'unavailable', reasons: ['unsupported'] } as const);
const UNKNOWN = Object.freeze({ kind: 'unknown' } as const);

function atLeast(value: number, ...gaps: readonly Gap[]): AgentTokenCount {
  if (value === 0) return { kind: 'unavailable', reasons: ['not_reported'] };
  const [first, ...rest] = AGENT_TOKEN_USAGE_GAP_REASONS.filter((reason) => gaps.includes(reason));
  if (first === undefined) throw new RangeError('A lower bound requires a reason.');
  return { kind: 'at_least', value, reasons: [first, ...rest] };
}

/** One bounded series per native process, shared by its turns and explicit compaction operations. */
export function createGrokBuildTokenUsage(): GrokBuildTokenUsage {
  const nonce = randomBytes(8).toString('hex');
  const scope = Object.freeze({ scopeId: `grok-materialization:${nonce}`, kind: 'materialization' as const });
  let bound = {
    inputTokens: 0, cachedReadTokens: 0, cacheCreationTokens: 0, outputTokens: 0, reasoningTokens: 0, modelCalls: 0,
  };
  const models = new Set<string>();
  let revision = -1;
  const prompts = new Set<string>();
  const gaps = new Set<Gap>();

  const observation = (measurement: unknown) => {
    const parsed = safeParseAgentTokenUsageObservation({
      observationId: `grok-usage:${nonce}:${revision + 1}`,
      view: GROK_BUILD_MATERIALIZATION_USAGE_VIEW, scope, measurement, finality: 'open',
    });
    if (!parsed.success) {
      return throwAgentProviderContractError(PROVIDER_KEY, 'usage_invalid', 'Grok usage left the token-usage contract.');
    }
    return parsed.data;
  };

  return Object.freeze({
    has: (promptId: string) => prompts.has(promptId),
    checkpoint(reason: 'not_reported' | 'native_result_incomplete' | 'observation_interrupted') {
      const result = observation({ kind: 'unavailable', reasons: [reason] });
      gaps.add(reason);
      revision += 1;
      return result;
    },
    observe(promptId: string, totals: GrokBuildTurnUsageTotals) {
      if (prompts.has(promptId)) {
        return throwAgentProviderContractError(PROVIDER_KEY, 'usage_identity_conflict', 'Grok reused a prompt identity across executions.');
      }
      if (prompts.size >= AGENT_TOKEN_USAGE_LEDGER_LIMITS.retainedObservations) {
        return throwAgentProviderContractError(PROVIDER_KEY, 'usage_capacity_exceeded', 'Grok prompt identity capacity is exhausted.');
      }
      const next = { ...bound };
      for (const key of Object.keys(next) as (keyof typeof bound)[]) {
        next[key] += totals[key];
        if (!Number.isSafeInteger(next[key])) {
          return throwAgentProviderContractError(PROVIDER_KEY, 'usage_invalid', 'Grok accumulated usage exceeds the safe integer range.');
        }
      }
      const count = (value: number, ...reasons: Gap[]) => atLeast(value, ...reasons, ...gaps);
      const model = models.size === 0 && totals.models.length === 1
        || (models.size === 1 && totals.models.every((candidate) => models.has(candidate)))
        ? totals.models[0] ?? [...models][0]!
        : undefined;
      const result = observation({
        kind: 'snapshot',
        epoch: 0,
        revision: revision + 1,
        origin: { kind: 'fresh_zero', cause: 'initial' },
        comparison: {
          inputTokens: UNKNOWN, cacheReadInputTokens: UNKNOWN, cacheCreationInputTokens: UNKNOWN,
          cacheCreationFiveMinuteInputTokens: UNKNOWN, cacheCreationOneHourInputTokens: UNKNOWN,
          outputTokens: UNKNOWN, reasoningOutputTokens: UNKNOWN, modelCalls: UNKNOWN, turns: UNKNOWN,
        },
        coverage: { kind: 'unknown', reasons: ['coverage_unknown'] },
        counters: {
          inputTokens: count(next.inputTokens, 'coverage_unknown'),
          cacheReadInputTokens: count(next.cachedReadTokens, 'not_reported', 'coverage_unknown'),
          cacheCreationInputTokens: count(next.cacheCreationTokens, 'not_reported', 'coverage_unknown'),
          cacheCreationFiveMinuteInputTokens: UNSUPPORTED,
          cacheCreationOneHourInputTokens: UNSUPPORTED,
          outputTokens: count(next.outputTokens, 'coverage_unknown'),
          reasoningOutputTokens: count(next.reasoningTokens, 'not_reported', 'coverage_unknown'),
          modelCalls: count(next.modelCalls, 'coverage_unknown'),
          turns: UNSUPPORTED,
        },
        attribution: model === undefined || containsGrokBuildSensitiveText(model)
          ? { kind: 'unknown' }
          : { kind: 'model', model: { modelId: model } },
      });
      for (const model of totals.models) models.add(model);
      bound = next;
      prompts.add(promptId);
      revision += 1;
      return result;
    },
  });
}
