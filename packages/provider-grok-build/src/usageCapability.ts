// ------------------------------------------------------------------------------------------------
//                usageCapability.ts - Main-session usage population and counters
// ------------------------------------------------------------------------------------------------

import { parseAgentTokenUsageCapability, type AgentTokenUsageCapability } from '@agen-ai/agent-protocol';

/**
 * Grok's `turn_completed` totals are per prompt and include the prompt's subagents (on 1.0.77 and 1.0.88 a
 * parent's `modelCalls` equals its own calls plus its subagents'), so subagent usage is never added again.
 * Compaction may omit usage; its missing checkpoint adds no tokens and keeps later totals incomplete.
 * Accumulate each admitted prompt once in its owning process, including prompts Grok starts itself.
 */
export const GROK_BUILD_MATERIALIZATION_USAGE_VIEW = Object.freeze({
  viewId: 'grok-build-turn-completed-bound',
  authority: 'authoritative',
  accounting: 'snapshot',
  population: Object.freeze({ descendants: 'included', auxiliary: 'unknown' }),
  countBasis: Object.freeze({ modelCalls: 'provider_reported', turns: 'unsupported' }),
} as const);

const REPORTED_COUNTERS = [
  'inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens', 'reasoningOutputTokens', 'modelCalls',
] as const;

export const GROK_BUILD_TOKEN_USAGE_CAPABILITY: AgentTokenUsageCapability = parseAgentTokenUsageCapability({
  kind: 'supported',
  views: [{
    view: GROK_BUILD_MATERIALIZATION_USAGE_VIEW,
    scopeKind: 'materialization',
    reportedCounters: REPORTED_COUNTERS,
    attribution: ['model', 'unknown'],
  }],
});

