// ------------------------------------------------------------------------------------------------
//                capabilityValues.ts - Static capability values of the Claude Code provider - Dependencies: protocol
// ------------------------------------------------------------------------------------------------
// The capability factory, the environment ports, turn input and usage all read these; none may import from node/.

import {
  AGENT_ENVIRONMENT_DOMAINS, parseAgentTokenUsageCapability, type AgentOperationInputCapability, type AgentTokenUsageCapability,
} from '@agen-ai/agent-protocol';

export const CLAUDE_CODE_ENVIRONMENT_CAPABILITY = Object.freeze({ kind: 'read', domains: AGENT_ENVIRONMENT_DOMAINS } as const);

/** Anthropic's documented per-image limits for the Messages API (5 MB, 8000 px per side). */
export function claudeCodeInputCapability(): AgentOperationInputCapability {
  return {
    text: true,
    images: {
      kind: 'supported',
      sourceKinds: ['local_file'],
      mediaTypes: ['image/png', 'image/jpeg', 'image/webp'],
      maxImages: 20,
      maxBytesPerImage: 5 * 1_024 * 1_024,
      maxTotalBytes: 20 * 1_024 * 1_024,
      maxWidthPixels: 8_000,
      maxHeightPixels: 8_000,
      maxPixelsPerImage: 64_000_000,
      supportsImageOnly: true,
    },
    contentReferences: { kind: 'unsupported' },
  };
}

const COUNT_BASIS = Object.freeze({ modelCalls: 'unsupported', turns: 'unsupported' } as const);
export const CLAUDE_CODE_QUERY_VIEW = Object.freeze({
  viewId: 'claude-code-query-model-usage', authority: 'authoritative', accounting: 'snapshot', countBasis: COUNT_BASIS,
  population: Object.freeze({ descendants: 'included', auxiliary: 'unknown' }),
} as const);
export const CLAUDE_CODE_TURN_VIEW = Object.freeze({
  viewId: 'claude-code-main-loop-turn', authority: 'detail', accounting: 'delta', countBasis: COUNT_BASIS,
  population: Object.freeze({ descendants: 'excluded', auxiliary: 'unknown' }),
} as const);
export const CLAUDE_CODE_REPORTED_COUNTERS = Object.freeze([
  'inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'cacheCreationFiveMinuteInputTokens',
  'cacheCreationOneHourInputTokens', 'outputTokens',
] as const);

export const CLAUDE_CODE_TOKEN_USAGE_CAPABILITY: AgentTokenUsageCapability = parseAgentTokenUsageCapability({
  kind: 'supported',
  views: [
    { view: CLAUDE_CODE_QUERY_VIEW, scopeKind: 'materialization', reportedCounters: CLAUDE_CODE_REPORTED_COUNTERS, attribution: ['model', 'unknown', 'mixed'] },
    { view: CLAUDE_CODE_TURN_VIEW, scopeKind: 'turn', reportedCounters: CLAUDE_CODE_REPORTED_COUNTERS, attribution: ['unknown'] },
  ],
});
