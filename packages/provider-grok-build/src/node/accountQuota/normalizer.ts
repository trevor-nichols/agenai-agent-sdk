// ------------------------------------------------------------------------------------------------
//             normalizer.ts - Grok Build account quota projection
// ------------------------------------------------------------------------------------------------

import {
  parseAgentAccountQuotaSnapshot,
  parseAgentIsoDateTime,
  type AgentAccountQuotaSnapshot,
  type AgentAccountQuotaWindow,
  type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';

import {
  parseGrokBuildAccountQuotaBilling,
  type GrokBuildNativeBillingConfig,
  type GrokBuildNativeBillingResponse,
} from './native.js';

const GROK_BUILD_ACCOUNT_POOL_ID = 'grok-build-account';
const GROK_BUILD_ACCOUNT_WINDOW_ID = 'current-period';
const GROK_BUILD_ACCOUNT_WINDOW_LABEL = 'Grok Build included quota';
const MAX_SAFE_DURATION_SECONDS = Number.MAX_SAFE_INTEGER;

export interface GrokBuildAccountQuotaNormalizer {
  readonly captureRead: () => number;
  readonly applyRead: (
    input: unknown,
    observedAt: AgentIsoDateTime,
    capturedRevision: number,
  ) => AgentAccountQuotaSnapshot;
  readonly current: () => AgentAccountQuotaSnapshot | null;
}

function invalid(message: string): never {
  throw new TypeError(`Grok Build account quota normalization failed: ${message}`);
}

function unavailable(sourceId: string, observedAt: AgentIsoDateTime): AgentAccountQuotaSnapshot {
  return parseAgentAccountQuotaSnapshot({
    schemaVersion: 1,
    sourceId,
    observedAt,
    state: 'temporarily_unavailable',
  });
}

function validRevision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    invalid('capturedRevision must be a nonnegative safe integer.');
  }
}

function durationSeconds(
  start: AgentIsoDateTime | undefined,
  end: AgentIsoDateTime | undefined,
): number | undefined {
  if (start === undefined || end === undefined) return undefined;
  const milliseconds = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) {
    invalid('currentPeriod.end must follow currentPeriod.start.');
  }
  if (
    milliseconds % 1_000 !== 0
    || milliseconds / 1_000 > MAX_SAFE_DURATION_SECONDS
  ) {
    return undefined;
  }
  return milliseconds / 1_000;
}

function periodAndBoundaries(
  config: GrokBuildNativeBillingConfig,
  observedAt: AgentIsoDateTime,
): Pick<AgentAccountQuotaWindow, 'period' | 'startsAt' | 'reset'> {
  const nativePeriod = config.currentPeriod;
  const start = nativePeriod?.start ?? config.billingPeriodStart;
  const end = nativePeriod?.end ?? config.billingPeriodEnd;
  const startsAt = start == null ? undefined : parseAgentIsoDateTime(start);
  const resetsAt = end == null ? undefined : parseAgentIsoDateTime(end);
  const duration = durationSeconds(startsAt, resetsAt);
  const fixed = nativePeriod?.type === 'weekly'
    || nativePeriod?.type === 'USAGE_PERIOD_TYPE_WEEKLY';
  const period = {
    kind: fixed ? 'fixed' as const : 'unknown' as const,
    ...(duration === undefined ? {} : { durationSeconds: duration }),
  };

  return {
    period,
    ...(startsAt === undefined ? {} : { startsAt }),
    ...(resetsAt === undefined
      ? {}
      : {
          reset: {
            at: resetsAt,
            precision: 'reported' as const,
            observedAt,
          },
        }),
  };
}

function availableSnapshot(
  sourceId: string,
  native: GrokBuildNativeBillingResponse,
  observedAt: AgentIsoDateTime,
): AgentAccountQuotaSnapshot {
  const config = native.config;
  if (config == null) return unavailable(sourceId, observedAt);

  const boundaries = periodAndBoundaries(config, observedAt);
  const limit = config.monthlyLimit?.val ?? 0;
  const rawPercentage = config.creditUsagePercent ?? (limit > 0 ? (config.used?.val ?? 0) / limit * 100 : undefined);
  const usedPercent = rawPercentage === undefined ? undefined : Math.max(0, Math.min(100, rawPercentage));
  const window: AgentAccountQuotaWindow = {
    poolId: GROK_BUILD_ACCOUNT_POOL_ID,
    windowId: GROK_BUILD_ACCOUNT_WINDOW_ID,
    label: GROK_BUILD_ACCOUNT_WINDOW_LABEL,
    allowanceKind: 'included',
    // Unified billing is explicitly account-wide.  A non-unified response
    // does not identify a product with a separately qualified public ID, so
    // keep its scope unknown rather than deriving it from a display label.
    applicability: config.isUnifiedBillingUser === true
      ? { kind: 'account' }
      : { kind: 'unknown' },
    ...boundaries,
    measurement: usedPercent === undefined ? { kind: 'unknown' } : { kind: 'percentage', usedPercent },
    observedAt,
  };

  const candidate = {
    schemaVersion: 1 as const,
    sourceId,
    observedAt,
    state: 'available' as const,
    // Grok's Cent denomination is undocumented.  Monetary
    // fields are intentionally omitted, so a complete public billing
    // snapshot cannot be claimed even when the percentage is present.
    completeness: 'partial' as const,
    windows: usedPercent === undefined && config.currentPeriod == null
      && boundaries.startsAt === undefined && boundaries.reset === undefined ? [] : [window],
    allowance: {
      included: 'unknown' as const,
      extra: 'unknown' as const,
      reserve: 'unknown' as const,
    },
  };
  return parseAgentAccountQuotaSnapshot(candidate);
}

export function createGrokBuildAccountQuotaNormalizer(input: Readonly<{
  readonly sourceId: string;
}>): GrokBuildAccountQuotaNormalizer {
  const sourceId = input.sourceId;
  // Validate source identity at construction time, matching the other
  // provider-local normalizers and avoiding a later invalid stale fallback.
  parseAgentAccountQuotaSnapshot({
    schemaVersion: 1,
    sourceId,
    observedAt: parseAgentIsoDateTime('1970-01-01T00:00:00.000Z'),
    state: 'temporarily_unavailable',
  });

  let revision = 0;
  let current: AgentAccountQuotaSnapshot | null = null;

  return Object.freeze({
    captureRead(): number {
      return revision;
    },

    applyRead(
      inputValue: unknown,
      observedAt: AgentIsoDateTime,
      capturedRevision: number,
    ): AgentAccountQuotaSnapshot {
      validRevision(capturedRevision);
      // Do not parse an old response at all.  A newer accepted observation
      // fences this read, including malformed or oversized native input.
      if (capturedRevision !== revision) {
        if (current !== null) return current;
        return unavailable(sourceId, parseAgentIsoDateTime(observedAt));
      }

      const timestamp = parseAgentIsoDateTime(observedAt);
      const native = parseGrokBuildAccountQuotaBilling(inputValue);
      const snapshot = availableSnapshot(sourceId, native, timestamp);
      revision += 1;
      current = snapshot;
      return snapshot;
    },

    current: () => current,
  });
}
