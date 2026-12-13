// ------------------------------------------------------------------------------------------------
//                usage.ts - One authoritative observation for each completed SDK run
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  AGENT_TOKEN_USAGE_COUNTERS,
  parseAgentTokenUsageObservation,
  type AgentTokenUsageCounters, type AgentTokenUsageObservation, type AgentInexactTokenCount,
} from '@agen-ai/agent-protocol';
import { cursorCompactionUsageView, cursorUsageView, cursorDetailUsageView } from '../capabilities.js';
import { record } from './native.js';
import type { AgentTurnId } from '@agen-ai/agent-protocol';

const nativeNames = new Map<string, string>([
  ['inputTokens', 'inputTokens'], ['outputTokens', 'outputTokens'],
  ['cacheReadInputTokens', 'cacheReadTokens'], ['cacheCreationInputTokens', 'cacheWriteTokens'],
  ['reasoningOutputTokens', 'reasoningTokens'],
]);

export function cursorUsage(turnId: AgentTurnId, nativeUsage: unknown, interrupted: boolean, detail?: number): AgentTokenUsageObservation {
  const parent = `cursor-run:${createHash('sha256').update(turnId).digest('hex')}`;
  const id = detail === undefined ? parent : `${parent}:${detail}`;
  return observed(nativeUsage, interrupted, {
    observationId: id,
    view: detail === undefined ? cursorUsageView : cursorDetailUsageView,
    scope: { kind: 'turn', turnId, scopeId: id, ...(detail === undefined ? {} : { containedIn: parent }) },
    finality: 'final',
  });
}

// A manual compaction enters no SDK turn, so its run is accounted as its own model-call scope.
export function cursorCompactionUsage(invocation: string, nativeUsage: unknown, interrupted: boolean): AgentTokenUsageObservation {
  const id = `cursor-compaction:${createHash('sha256').update(invocation).digest('hex')}`;
  return observed(nativeUsage, interrupted, {
    observationId: id, view: cursorCompactionUsageView, scope: { kind: 'model_call', scopeId: id }, finality: 'final',
  });
}

function observed(nativeUsage: unknown, interrupted: boolean, observation: object): AgentTokenUsageObservation {
  const usage = record(nativeUsage);
  const unavailable = interrupted ? 'observation_interrupted' : 'not_reported';
  const counters = Object.fromEntries(AGENT_TOKEN_USAGE_COUNTERS.map((counter) => {
    const name = nativeNames.get(counter);
    const count = name ? usage[name] : undefined;
    const value: AgentInexactTokenCount = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
      ? { kind: 'at_least', value: count, reasons: ['coverage_unknown'] }
      : { kind: 'unavailable', reasons: name ? [unavailable] : ['unsupported'] };
    return [counter, value];
  })) as AgentTokenUsageCounters<AgentInexactTokenCount>;
  return parseAgentTokenUsageObservation({
    ...observation,
    measurement: nativeUsage === undefined
      ? { kind: 'unavailable', reasons: [unavailable] }
      : { kind: 'delta', coverage: { kind: 'unknown', reasons: ['coverage_unknown'] }, counters, attribution: { kind: 'unknown' } },
  });
}
