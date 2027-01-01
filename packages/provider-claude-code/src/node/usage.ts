// ------------------------------------------------------------------------------------------------
//                usage.ts - Claude result usage as two non-additive views (D25) - Dependencies: protocol
// ------------------------------------------------------------------------------------------------
// The authoritative view is the latest result's `modelUsage`, summed over models: cumulative for the
// query, subagents included (the 2.1.328 recording shows modelUsage above the main-loop usage when a
// subagent ran). The detail view is one turn's main-loop `usage`, contained in the snapshot and never
// added to it. Each materialization is one epoch; conversation_reset opens the next. A zeroed error
// result is unavailable, never zero. Thinking tokens are already in output tokens.

import { randomBytes } from 'node:crypto';

import {
  AGENT_TOKEN_USAGE_GAP_REASONS, compareStringsByUnicodeCodePoint, safeParseAgentTokenUsageObservation, type AgentTokenCount,
  type AgentTokenUsageGapReason, type AgentTokenUsageObservation, type AgentTurnId,
} from '@agen-ai/agent-protocol';
import { sumDisjointTokenCounts, throwAgentProviderContractError } from '@agen-ai/agent-runtime';

import { CLAUDE_CODE_QUERY_VIEW, CLAUDE_CODE_REPORTED_COUNTERS as REPORTED, CLAUDE_CODE_TURN_VIEW } from '../capabilityValues.js';
import { CLAUDE_CODE_PROVIDER_KEY } from '../index.js';
import { claudeCodeProviderFitted } from './fit.js';
import { nativeCount, nativeRecord, type NativeRecord } from './sdk/contracts.js';
import type { ClaudeCodeOutputSink } from './turn/publication.js';

const UNREPORTED = ['reasoningOutputTokens', 'modelCalls', 'turns'] as const;
const UNSUPPORTED = Object.freeze({ kind: 'unavailable', reasons: ['unsupported'] } as const);
/** Results Claude ends between model responses: their usage covers every request the turn made. */
const SETTLED_ERRORS = new Set(['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']);

type Gap = AgentTokenUsageGapReason;
type Values = Readonly<Record<'input' | 'cacheRead' | 'cacheCreation' | 'cache5m' | 'cache1h' | 'output', number | null>>;

const reasons = (gaps: ReadonlySet<Gap>) => {
  const [first, ...rest] = AGENT_TOKEN_USAGE_GAP_REASONS.filter((reason) => gaps.has(reason));
  if (first === undefined) throw new RangeError('An inexact usage measurement requires a reason.');
  return [first, ...rest] as const;
};
const unavailable = (gaps: ReadonlySet<Gap>) => ({ kind: 'unavailable' as const, reasons: reasons(gaps) });
const coverage = (gaps: ReadonlySet<Gap>) => (gaps.size === 0 ? { kind: 'complete' } : { kind: 'partial', reasons: reasons(gaps) });
const zeroed = (values: Values) => Object.values(values).every((value) => value === null || value === 0);
const count = (value: unknown) => nativeCount(value) ?? null;

function modelValues(entry: NativeRecord): Values {
  return {
    input: count(entry.inputTokens), cacheRead: count(entry.cacheReadInputTokens), cacheCreation: count(entry.cacheCreationInputTokens),
    cache5m: count(entry.cacheCreationEphemeral5mInputTokens), cache1h: count(entry.cacheCreationEphemeral1hInputTokens), output: count(entry.outputTokens),
  };
}

function turnValues(usage: NativeRecord): Values {
  const cache = nativeRecord(usage.cache_creation);
  return {
    input: count(usage.input_tokens), cacheRead: count(usage.cache_read_input_tokens), cacheCreation: count(usage.cache_creation_input_tokens),
    cache5m: count(cache.ephemeral_5m_input_tokens), cache1h: count(cache.ephemeral_1h_input_tokens), output: count(usage.output_tokens),
  };
}

export type ClaudeCodeUsageOrigin = 'fresh_zero' | 'historical' | 'unknown';

/** An unrepresentable usage report must not interrupt the query or change a turn's outcome. */
export function publishClaudeCodeUsage(outputs: ClaudeCodeOutputSink, collect: () => readonly AgentTokenUsageObservation[]): void {
  try {
    for (const observation of collect()) outputs.event({ type: 'usage.observed', payload: observation });
  } catch {
    outputs.event({ type: 'runtime.warning', payload: { code: 'claude_code_usage_not_reported',
      message: claudeCodeProviderFitted('Claude Code reported usage the Agent Protocol cannot carry.') } });
  }
}

export function createClaudeCodeUsage(origin: ClaudeCodeUsageOrigin) {
  const nonce = randomBytes(8).toString('hex');
  const scope = Object.freeze({ scopeId: `claude-code-query:${nonce}`, kind: 'materialization' as const });
  const lost = new Set<Gap>();
  let epoch = 0;
  let epochOrigin: { kind: ClaudeCodeUsageOrigin; cause: 'initial' | 'native_reset' } = { kind: origin, cause: 'initial' };
  let revision = 0;
  let observations = 0;
  let turns = 0;

  const reject = (message: string): never => throwAgentProviderContractError(CLAUDE_CODE_PROVIDER_KEY, 'usage_invalid', message);

  function counters(values: Values, gaps: ReadonlySet<Gap>) {
    const exactOr = (value: number | null): AgentTokenCount => value === null ? unavailable(new Set<Gap>(['not_reported']))
      : gaps.size === 0 ? { kind: 'exact', value } : { kind: 'at_least', value, reasons: reasons(gaps) };
    const defaultedGaps = new Set<Gap>([...gaps, 'not_reported']);
    const defaulted = (value: number | null): AgentTokenCount => value === null || value === 0 ? unavailable(defaultedGaps)
      : { kind: 'at_least', value, reasons: reasons(defaultedGaps) };
    const cacheRead = defaulted(values.cacheRead);
    const cacheCreation = defaulted(values.cacheCreation);
    return {
      inputTokens: sumDisjointTokenCounts(CLAUDE_CODE_PROVIDER_KEY, exactOr(values.input), cacheRead, cacheCreation),
      cacheReadInputTokens: cacheRead,
      cacheCreationInputTokens: cacheCreation,
      cacheCreationFiveMinuteInputTokens: defaulted(values.cache5m),
      cacheCreationOneHourInputTokens: defaulted(values.cache1h),
      outputTokens: exactOr(values.output),
      reasoningOutputTokens: UNSUPPORTED, modelCalls: UNSUPPORTED, turns: UNSUPPORTED,
    };
  }

  function parse(view: object, viewScope: object, measurement: object, finality: 'open' | 'final'): AgentTokenUsageObservation {
    observations += 1;
    const parsed = safeParseAgentTokenUsageObservation({
      observationId: `claude-code-usage:${nonce}:${observations}`, view, scope: viewScope, measurement, finality,
    });
    return parsed.success ? parsed.data : reject('Claude Code reported usage outside the token-usage contract.');
  }

  function snapshot(result: NativeRecord, gaps: ReadonlySet<Gap>) {
    const models = Object.entries(nativeRecord(result.modelUsage)).map(([model, entry]) => ({ model, values: modelValues(nativeRecord(entry)) }));
    if (result.is_error === true && models.every((entry) => zeroed(entry.values))) {
      return unavailable(new Set<Gap>([...gaps, 'native_result_incomplete']));
    }
    if (models.length === 0) return unavailable(new Set<Gap>([...gaps, 'not_reported']));
    // A model key holding a credential is published as its alias; rows follow the published ids' code-point order.
    const rows = models.map((entry) => ({ model: { modelId: entry.model }, counters: counters(entry.values, gaps) }))
      .sort((left, right) => compareStringsByUnicodeCodePoint(left.model.modelId, right.model.modelId));
    const sum = (name: (typeof REPORTED)[number]) => {
      const values = rows.map((row) => row.counters[name]);
      return values.length === 1 ? values[0]! : sumDisjointTokenCounts(CLAUDE_CODE_PROVIDER_KEY, values[0]!, ...values.slice(1));
    };
    revision += 1;
    return {
      kind: 'snapshot', epoch, revision, origin: epochOrigin,
      comparison: Object.fromEntries([
        ...REPORTED.map((name) => [name, { kind: 'stable', populationId: scope.scopeId }]),
        ...UNREPORTED.map((name) => [name, { kind: 'unknown' }]),
      ]),
      coverage: coverage(gaps),
      counters: Object.fromEntries([...REPORTED.map((name) => [name, sum(name)]), ...UNREPORTED.map((name) => [name, UNSUPPORTED])]),
      attribution: rows.length === 1 ? { kind: 'model', model: rows[0]!.model }
        : { kind: 'mixed', rowCoverage: gaps.size === 0 ? 'complete' : 'partial', rows },
    };
  }

  function observeQuery(result: NativeRecord, interrupted = false) {
    const gaps = new Set<Gap>();
    if (interrupted) gaps.add('observation_interrupted');
    if (result.is_error === true && !SETTLED_ERRORS.has(String(result.subtype))) gaps.add('native_result_incomplete');
    // The query remains incomplete even when this particular snapshot cannot be published.
    for (const gap of gaps) lost.add(gap);
    const query = parse(CLAUDE_CODE_QUERY_VIEW, scope, snapshot(result, lost), 'open');
    return { query, gaps };
  }

  return Object.freeze({
    /** The query snapshot for any result; plus this turn's main-loop detail when the result is the turn's own. */
    observe(result: NativeRecord, turn: Readonly<{ turnId: AgentTurnId; interrupted: boolean }> | undefined): readonly AgentTokenUsageObservation[] {
      const { query, gaps } = observeQuery(result, turn?.interrupted);
      if (!turn) return [query];
      turns += 1;
      const turnScope = { scopeId: `claude-code-turn:${nonce}:${turns}`, kind: 'turn', turnId: turn.turnId, containedIn: scope.scopeId };
      const values = turnValues(nativeRecord(result.usage));
      const detail = result.is_error === true && zeroed(values)
        ? unavailable(new Set<Gap>([...gaps, 'native_result_incomplete']))
        : { kind: 'delta', coverage: coverage(gaps), counters: counters(values, gaps), attribution: { kind: 'unknown' } };
      return [query, parse(CLAUDE_CODE_TURN_VIEW, turnScope, detail, 'final')];
    },
    /** A shared result can account for the query even when this turn has no attributable delta. */
    interrupted(turnId: AgentTurnId, queryResult?: NativeRecord): readonly AgentTokenUsageObservation[] {
      const missing = unavailable(new Set<Gap>(['observation_interrupted']));
      const query = queryResult ? observeQuery(queryResult).query : parse(CLAUDE_CODE_QUERY_VIEW, scope, missing, 'open');
      if (!queryResult) lost.add('observation_interrupted');
      turns += 1;
      const turnScope = { scopeId: `claude-code-turn:${nonce}:${turns}`, kind: 'turn', turnId, containedIn: scope.scopeId };
      return [query, parse(CLAUDE_CODE_TURN_VIEW, turnScope, missing, 'final')];
    },
    /** conversation_reset: Claude started a new conversation in the same process. */
    reset(): void {
      lost.clear();
      // An epoch with no snapshot yet has nothing to close: its counting simply restarts at zero.
      if (revision === 0) { epochOrigin = { kind: 'fresh_zero', cause: epochOrigin.cause }; return; }
      if (epoch >= 15) return;
      epoch += 1;
      revision = 0;
      epochOrigin = { kind: 'fresh_zero', cause: 'native_reset' };
    },
  });
}

export type ClaudeCodeUsage = ReturnType<typeof createClaudeCodeUsage>;
