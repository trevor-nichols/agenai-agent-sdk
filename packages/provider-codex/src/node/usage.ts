// ------------------------------------------------------------------------------------------------
//                usage.ts - Codex session token totals, including subagent threads, as one snapshot series - Dependencies: contextUsage
// ------------------------------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import { z } from 'zod/v4';
import {
  AGENT_TOKEN_USAGE_COUNTERS,
  AGENT_TOKEN_USAGE_GAP_REASONS,
  AGENT_TOKEN_USAGE_LIMITS,
  parseAgentProviderKey,
  safeParseAgentTokenUsageObservation,
  type AgentTokenCount,
  type AgentTokenUsageCounterName,
  type AgentTokenUsageGapReason,
  type AgentTokenUsageReasons,
} from '@agen-ai/agent-protocol';
import {
  createAgentEventOutput,
  createAgentProviderEvidence,
  createTokenUsagePendingBuffer,
  throwAgentProviderContractError,
  type AgentProviderEventOutput,
  type AgentTokenUsageDelivery,
} from '@agen-ai/agent-runtime';

import { CODEX_REPORTED_COUNTERS, CODEX_THREAD_USAGE_VIEW } from '../capabilities.js';
import type { CodexContextUsage } from './contextUsage.js';
import { markCodexEvidenceIdentities } from './nativeEvidenceIds.js';
import { codexRecord, codexString, isCodexAppServerNotification, type CodexAppServerInboundMessage } from './protocol.js';
import { createCodexSessionThreads, type CodexSessionThreads } from './sessionThreads.js';

// ------------------------------------------------------------------------------------------------
//                Native Shape And Declared View
// ------------------------------------------------------------------------------------------------

const PROVIDER_KEY = parseAgentProviderKey('codex');
export const CODEX_TOKEN_USAGE_METHOD = 'thread/tokenUsage/updated';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const breakdown = z.object({
  totalTokens: count,
  inputTokens: count,
  cachedInputTokens: count,
  cacheWriteInputTokens: count.optional(),
  outputTokens: count,
  reasoningOutputTokens: count,
});
const notification = z.object({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  tokenUsage: z.object({ total: breakdown, last: breakdown, modelContextWindow: count.nullable().optional() }),
});
type NativeTotals = z.infer<typeof breakdown>;
type NativeReport = z.infer<typeof notification>;
type NativeUsage = NativeReport['tokenUsage'];

export { CODEX_REPORTED_COUNTERS, CODEX_THREAD_USAGE_VIEW };

/**
 * `total` accumulates every sampled `last`; `last` may be a post-compaction estimate, so it is never a
 * delta. Each subagent runs in its own thread with its own total, and the session adds them all.
 */
const NATIVE_COUNTERS = Object.freeze({
  inputTokens: 'inputTokens',
  cacheReadInputTokens: 'cachedInputTokens',
  outputTokens: 'outputTokens',
  reasoningOutputTokens: 'reasoningOutputTokens',
} as const satisfies Record<(typeof CODEX_REPORTED_COUNTERS)[number], keyof NativeTotals>);

// ------------------------------------------------------------------------------------------------
//                Materialization Series
// ------------------------------------------------------------------------------------------------

/** `thread/start` counts from zero; resume and fork restore persisted totals of unknown completeness. */
export type CodexThreadUsageOrigin = 'started' | 'continued';
export type CodexTurnUsageOutcome = 'completed' | 'canceled' | 'failed';

export interface CodexTokenUsage {
  /**
   * Follows the session's thread tree and counts each thread's latest total. Only the active native
   * turn covers new main-thread execution; a descendant's total covers it whenever a turn is active.
   */
  readonly observe: (message: CodexAppServerInboundMessage, activeTurnId: string | null) => void;
  /** A canceled or failed turn may have spent unreported tokens; later totals become lower bounds. */
  readonly settle: (outcome: CodexTurnUsageOutcome) => void;
  /** `preceding` is what the delivery publishes before the drained outputs, in order. */
  readonly drain: (delivery: AgentTokenUsageDelivery, preceding?: readonly AgentProviderEventOutput[]) => AgentProviderEventOutput[];
}

/** Without a live app-server the notification has no established meaning and is dropped unread. */
const UNQUALIFIED_USAGE: CodexTokenUsage = Object.freeze({ observe() {}, settle() {}, drain: () => [] });

const UNSUPPORTED = Object.freeze({ kind: 'unavailable', reasons: Object.freeze(['unsupported'] as const) });
const ZERO: readonly number[] = Object.freeze(CODEX_REPORTED_COUNTERS.map(() => 0));
/** Reports from threads not yet known to belong to the session wait, latest per thread, within this bound. */
const HELD_THREAD_LIMIT = 64;

function reasons(gaps: ReadonlySet<AgentTokenUsageGapReason>): AgentTokenUsageReasons {
  const [first, ...rest] = AGENT_TOKEN_USAGE_GAP_REASONS.filter((reason) => gaps.has(reason));
  if (first === undefined) throw new RangeError('An inexact usage measurement requires a reason.');
  return [first, ...rest];
}

const mapped = (totals: NativeTotals): readonly number[] =>
  CODEX_REPORTED_COUNTERS.map((name) => totals[NATIVE_COUNTERS[name]]);

/** ContextWindowExceeded overwrites the total with the window size and zeroes every component. */
const isContextWindowFill = (usage: NativeUsage): boolean =>
  usage.modelContextWindow != null && usage.modelContextWindow > 0
  && usage.total.totalTokens === usage.modelContextWindow && (usage.total.cacheWriteInputTokens ?? 0) === 0
  && mapped(usage.total).every((value) => value === 0);

function reject(code: 'usage_invalid' | 'usage_counter_regression' | 'usage_capacity_exceeded',
  message: string): never {
  return throwAgentProviderContractError(PROVIDER_KEY, code, message);
}

/**
 * `threads` is the session's thread tree, shared with the mapper; observing a message twice is harmless.
 * `context` is the session's occupancy series; a series of one materialization would restart within the
 * session the runtime validates, so without the session's there is no occupancy.
 */
export function createCodexTokenUsage(
  liveAppServer: boolean,
  origin: CodexThreadUsageOrigin,
  mainThreadId: string,
  threads: CodexSessionThreads = createCodexSessionThreads(mainThreadId),
  context?: CodexContextUsage,
): CodexTokenUsage {
  if (!liveAppServer) return UNQUALIFIED_USAGE;
  const nonce = randomBytes(8).toString('hex');
  const scope = Object.freeze({ scopeId: `codex-thread:${nonce}`, kind: 'materialization' } as const);
  const pending = createTokenUsagePendingBuffer({ providerKey: PROVIDER_KEY });
  /** Each thread's latest counters and the counters it had when the current epoch began. */
  const series = new Map<string, Readonly<{ latest: readonly number[]; base: readonly number[] }>>();
  const held = new Map<string, NativeReport>();
  const sources: unknown[] = [];
  const lost = new Set<AgentTokenUsageGapReason>();
  let measured = false;
  let source: unknown;
  let epoch = 0;
  let revision = -1;
  let observations = 0;
  let emitted: string | undefined;
  let resetPending = false;
  let observedSinceSettlement = false;
  let initialOrigin: CodexThreadUsageOrigin = origin;

  const retain = (measurement: unknown, evidence: unknown): void => {
    const parsed = safeParseAgentTokenUsageObservation({
      observationId: `codex-usage:${nonce}:${observations + 1}`,
      view: CODEX_THREAD_USAGE_VIEW, scope, measurement, finality: 'open',
    });
    if (!parsed.success) reject('usage_invalid', 'Codex token usage fell outside the token-usage contract.');
    pending.retain(parsed.data);
    sources.push(evidence);
    observations += 1;
  };

  const sessionTotals = (): readonly number[] => CODEX_REPORTED_COUNTERS.map((_name, index) =>
    [...series.values()].reduce((sum, thread) => sum + thread.latest[index]! - thread.base[index]!, 0));

  const checkpoint = (): void => {
    if (!measured || resetPending) return;
    const totals = sessionTotals();
    const key = JSON.stringify([epoch, totals, [...lost].sort()]);
    if (key === emitted) return;
    const gaps: ReadonlySet<AgentTokenUsageGapReason> = lost;
    const counted = (value: number, name: AgentTokenUsageCounterName): AgentTokenCount => {
      // Native deserialization erases absent subdivisions on every request. Even a positive
      // cumulative subdivision can omit earlier work; the total input/output fields are required.
      if (name === 'cacheReadInputTokens' || name === 'reasoningOutputTokens') {
        const missing = reasons(new Set<AgentTokenUsageGapReason>(['not_reported', ...gaps]));
        return value === 0 ? { kind: 'unavailable', reasons: missing } : { kind: 'at_least', value, reasons: missing };
      }
      return gaps.size === 0 ? { kind: 'exact', value } : { kind: 'at_least', value, reasons: reasons(gaps) };
    };
    const values: Partial<Record<AgentTokenUsageCounterName, AgentTokenCount>> = Object.fromEntries(
      CODEX_REPORTED_COUNTERS.map((name, index) => [name, counted(totals[index]!, name)]));
    retain({
        kind: 'snapshot',
        epoch,
        revision: revision + 1,
        origin: epoch === 0
          ? { kind: initialOrigin === 'started' ? 'fresh_zero' : 'unknown', cause: 'initial' }
          : { kind: 'fresh_zero', cause: 'native_reset' },
        comparison: Object.fromEntries(AGENT_TOKEN_USAGE_COUNTERS.map((name) => [name, name === 'inputTokens' || name === 'outputTokens'
          ? { kind: 'stable', populationId: scope.scopeId } : { kind: 'unknown' }])),
        coverage: gaps.size === 0 ? { kind: 'complete' } : { kind: 'partial', reasons: reasons(gaps) },
        counters: Object.fromEntries(AGENT_TOKEN_USAGE_COUNTERS.map((name) => [name, values[name] ?? UNSUPPORTED])),
        attribution: { kind: 'unknown' },
    }, source);
    emitted = key;
    revision += 1;
  };

  const count = (report: NativeReport, activeTurnId: string | null): void => {
    const currentExecution = report.threadId === mainThreadId ? report.turnId === activeTurnId : activeTurnId !== null;
    const usage = report.tokenUsage;
    for (const totals of [usage.total, usage.last]) {
      if (totals.cachedInputTokens > totals.inputTokens || totals.reasoningOutputTokens > totals.outputTokens) {
        reject('usage_invalid', 'Codex reported a token subset larger than its parent count.');
      }
    }
    if (report.threadId === mainThreadId) {
      context?.sample(isContextWindowFill(usage) ? undefined
        : { usedTokens: usage.last.totalTokens, modelContextWindow: usage.modelContextWindow },
      createAgentProviderEvidence({ category: 'provider_event', source: CODEX_TOKEN_USAGE_METHOD, data: report }));
    }
    if (isContextWindowFill(usage)) {
      if (!resetPending) {
        lost.add('counter_discontinuity');
        retain({ kind: 'unavailable', reasons: ['counter_discontinuity'] }, report);
      }
      resetPending = true;
      series.set(report.threadId, { latest: ZERO, base: series.get(report.threadId)?.base ?? ZERO });
      observedSinceSettlement ||= currentExecution;
      return;
    }
    if (resetPending) {
      if (measured) {
        if (epoch + 1 >= AGENT_TOKEN_USAGE_LIMITS.epochsPerScope) {
          reject('usage_capacity_exceeded', 'Codex reset thread token totals more often than one series holds.');
        }
        epoch += 1;
        for (const [threadId, thread] of series) series.set(threadId, { latest: thread.latest, base: thread.latest });
      } else {
        initialOrigin = 'started';
      }
      resetPending = false;
      observedSinceSettlement ||= currentExecution;
    }
    const counters = mapped(usage.total);
    const previous = series.get(report.threadId);
    if (previous && counters.some((value, index) => value < previous.latest[index]!)) {
      reject('usage_counter_regression', 'Codex thread token totals decreased without a native reset.');
    }
    observedSinceSettlement ||= currentExecution
      && (previous === undefined || counters.some((value, index) => value !== previous.latest[index]));
    series.set(report.threadId, { latest: counters, base: previous?.base ?? ZERO });
    measured = true;
    source = report;
    checkpoint();
  };

  const hold = (threadId: string, params: unknown): void => {
    const parsed = notification.safeParse(params);
    if (!parsed.success) return;
    held.delete(threadId);
    held.set(threadId, parsed.data);
    if (held.size > HELD_THREAD_LIMIT) held.delete(held.keys().next().value!);
  };

  return Object.freeze({
    observe(message: CodexAppServerInboundMessage, activeTurnId: string | null): void {
      threads.observe(message);
      for (const [threadId, report] of held) {
        if (!threads.includes(threadId)) continue;
        held.delete(threadId);
        count(report, activeTurnId);
      }
      if (!isCodexAppServerNotification(message) || message.method !== CODEX_TOKEN_USAGE_METHOD) return;
      const threadId = codexString(codexRecord(message.params).threadId);
      if (threadId !== undefined && !threads.includes(threadId)) {
        hold(threadId, message.params);
        return;
      }
      const parsed = notification.safeParse(message.params);
      if (!parsed.success) reject('usage_invalid', 'Codex reported token usage outside its recorded schema.');
      count(parsed.data, activeTurnId);
    },
    settle(outcome: CodexTurnUsageOutcome): void {
      if (outcome === 'canceled') lost.add('observation_interrupted');
      if (outcome === 'failed') lost.add('native_result_incomplete');
      if (!observedSinceSettlement) {
        const reason = outcome === 'completed' ? 'not_reported'
          : outcome === 'canceled' ? 'observation_interrupted' : 'native_result_incomplete';
        lost.add(reason);
        retain({ kind: 'unavailable', reasons: [reason] }, { outcome });
      } else {
        checkpoint();
      }
      observedSinceSettlement = false;
    },
    drain(delivery: AgentTokenUsageDelivery, preceding: readonly AgentProviderEventOutput[] = []): AgentProviderEventOutput[] {
      const events = pending.drain(delivery);
      const evidence = sources.splice(0);
      const outputs = [...events.map((event, index) => createAgentEventOutput(event, {
        evidence: createAgentProviderEvidence({ category: 'provider_event', source: CODEX_TOKEN_USAGE_METHOD, data: evidence[index] }),
      })), ...context?.drain(delivery, preceding) ?? []];
      for (const output of outputs) markCodexEvidenceIdentities(CODEX_TOKEN_USAGE_METHOD, output.evidence?.data);
      return outputs;
    },
  });
}
