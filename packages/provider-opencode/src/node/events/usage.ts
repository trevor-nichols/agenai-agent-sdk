// ------------------------------------------------------------------------------------------------
//                usage.ts - OpenCode session token usage including subagents - agent-protocol usage
// ------------------------------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';

import {
  AGENT_TOKEN_USAGE_GAP_REASONS,
  safeParseAgentTokenUsageObservation,
  type AgentTokenCount,
  type AgentTokenUsageGapReason,
  type AgentTokenUsageObservation,
} from '@agen-ai/agent-protocol';
import { throwAgentProviderContractError } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY as PROVIDER_KEY, OPENCODE_SESSION_USAGE_VIEW } from '../../capabilities.js';
import type { OpenCodeNative } from '../raw.js';
import { nativeCount, nativeRecord } from './types.js';

// ------------------------------------------------------------------------------------------------
//                Session Tree Totals
// ------------------------------------------------------------------------------------------------

export interface OpenCodeTokenTotals {
  readonly input: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

const ZERO: OpenCodeTokenTotals = Object.freeze({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 });

export function parseOpenCodeTokenTotals(value: OpenCodeNative | undefined): OpenCodeTokenTotals | undefined {
  const tokens = nativeRecord(value);
  const cache = nativeRecord(tokens?.cache);
  const input = nativeCount(tokens?.input);
  const output = nativeCount(tokens?.output);
  if (input === undefined || output === undefined) return undefined;
  return Object.freeze({
    input, output, reasoning: nativeCount(tokens?.reasoning) ?? 0,
    cacheRead: nativeCount(cache?.read) ?? 0, cacheWrite: nativeCount(cache?.write) ?? 0,
  });
}

export interface OpenCodeTokenUsage {
  /** The bound session's cumulative when the server started; earlier usage was reported by earlier servers. */
  readonly setBaseline: (sessionId: string, totals: OpenCodeTokenTotals) => void;
  readonly observeSession: (sessionId: string, totals: OpenCodeTokenTotals) => void;
  readonly observeModelCall: () => void;
  /** A snapshot when the totals changed since the last one, else undefined. */
  readonly take: () => AgentTokenUsageObservation | undefined;
  /**
   * The series ends early: the latest totals as a lower bound carrying the gap, even when no snapshot was due, so the
   * next server's baseline (OpenCode's stored totals) starts where this ended; with nothing observed, the gap alone.
   */
  readonly checkpoint: (reason: 'native_result_incomplete' | 'observation_interrupted') => AgentTokenUsageObservation;
}

type Gap = AgentTokenUsageGapReason;
const UNSUPPORTED = Object.freeze({ kind: 'unavailable', reasons: ['unsupported'] } as const);
const UNKNOWN = Object.freeze({ kind: 'unknown' } as const);

function atLeast(value: number, gaps: ReadonlySet<Gap>): AgentTokenCount {
  if (value === 0) return { kind: 'unavailable', reasons: ['not_reported'] };
  const [first, ...rest] = AGENT_TOKEN_USAGE_GAP_REASONS.filter((reason) => gaps.has(reason));
  if (first === undefined) throw new RangeError('A lower bound requires a reason.');
  return { kind: 'at_least', value, reasons: [first, ...rest] };
}

/** One bounded series per OpenCode server, shared by its turns and explicit compaction operations. */
export function createOpenCodeTokenUsage(): OpenCodeTokenUsage {
  const nonce = randomBytes(8).toString('hex');
  const scope = Object.freeze({ scopeId: `opencode-materialization:${nonce}`, kind: 'materialization' as const });
  const baselines = new Map<string, OpenCodeTokenTotals>();
  const latest = new Map<string, OpenCodeTokenTotals>();
  const gaps = new Set<Gap>(['coverage_unknown']);
  let modelCalls = 0;
  let revision = -1;
  let published = '';

  const observation = (measurement: unknown): AgentTokenUsageObservation => {
    const parsed = safeParseAgentTokenUsageObservation({
      observationId: `opencode-usage:${nonce}:${revision + 1}`,
      view: OPENCODE_SESSION_USAGE_VIEW, scope, measurement, finality: 'open',
    });
    if (!parsed.success) return throwAgentProviderContractError(PROVIDER_KEY, 'usage_invalid', 'OpenCode usage left the token-usage contract.');
    revision += 1;
    return parsed.data;
  };

  const totals = (): OpenCodeTokenTotals => {
    const sum = { ...ZERO };
    for (const [sessionId, current] of latest) {
      const base = baselines.get(sessionId) ?? ZERO;
      for (const key of Object.keys(sum) as (keyof OpenCodeTokenTotals)[]) {
        sum[key] += Math.max(0, current[key] - base[key]);
        if (!Number.isSafeInteger(sum[key])) {
          return throwAgentProviderContractError(PROVIDER_KEY, 'usage_invalid', 'OpenCode usage exceeds the safe integer range.');
        }
      }
    }
    return sum;
  };

  return Object.freeze<OpenCodeTokenUsage>({
    setBaseline(sessionId, value) {
      if (!latest.has(sessionId)) baselines.set(sessionId, value);
    },
    observeSession(sessionId, value) {
      const previous = latest.get(sessionId);
      // A session's cumulative only grows; a lower report (after compaction, say) keeps the higher bound.
      latest.set(sessionId, previous === undefined ? value : Object.freeze({
        input: Math.max(previous.input, value.input), output: Math.max(previous.output, value.output),
        reasoning: Math.max(previous.reasoning, value.reasoning), cacheRead: Math.max(previous.cacheRead, value.cacheRead),
        cacheWrite: Math.max(previous.cacheWrite, value.cacheWrite),
      }));
    },
    observeModelCall() { modelCalls += 1; },
    take: () => snapshot(false),
    checkpoint(reason) {
      gaps.add(reason);
      return snapshot(true) ?? observation({ kind: 'unavailable', reasons: [reason] });
    },
  });

  function snapshot(always: boolean): AgentTokenUsageObservation | undefined {
    const sum = totals();
    const signature = JSON.stringify([sum, modelCalls, [...gaps]]);
    if ((signature === published && !always) || (sum.input === 0 && sum.output === 0 && modelCalls === 0)) return undefined;
    published = signature;
    return observation({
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
        inputTokens: atLeast(sum.input + sum.cacheRead + sum.cacheWrite, gaps),
        cacheReadInputTokens: atLeast(sum.cacheRead, new Set([...gaps, 'not_reported'])),
        cacheCreationInputTokens: atLeast(sum.cacheWrite, new Set([...gaps, 'not_reported'])),
        cacheCreationFiveMinuteInputTokens: UNSUPPORTED,
        cacheCreationOneHourInputTokens: UNSUPPORTED,
        outputTokens: atLeast(sum.output + sum.reasoning, gaps),
        reasoningOutputTokens: atLeast(sum.reasoning, new Set([...gaps, 'not_reported'])),
        modelCalls: atLeast(modelCalls, gaps),
        turns: UNSUPPORTED,
      },
      attribution: { kind: 'unknown' },
    });
  }
}
