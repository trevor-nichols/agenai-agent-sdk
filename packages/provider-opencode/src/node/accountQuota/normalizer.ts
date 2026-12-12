// ------------------------------------------------------------------------------------------------
//             normalizer.ts - OpenCode Go account quota projection
// ------------------------------------------------------------------------------------------------

import {
  parseAgentAccountQuotaSnapshot,
  parseAgentIsoDateTime,
  type AgentAccountQuotaSnapshot,
  type AgentAccountQuotaWindow,
  type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';

import { OPENCODE_QUOTA_STATUS } from '../tolerance.js';
import {
  hasOpenCodeAccountQuotaUnmappedFields,
  parseOpenCodeAccountQuotaUsage,
  type OpenCodeNativeAccountQuotaUsage,
  type OpenCodeNativeUsageWindow,
} from './native.js';

const OPENCODE_GO_ACCOUNT_POOL_ID = 'opencode-go-account';
const WEEK_SECONDS = 7 * 24 * 60 * 60;

const WINDOW_SPECS = Object.freeze([
  {
    key: 'rolling',
    windowId: 'rolling',
    label: 'Rolling included quota',
    period: { kind: 'rolling' } as const,
  },
  {
    key: 'weekly',
    windowId: 'weekly',
    label: 'Weekly included quota',
    period: { kind: 'fixed', durationSeconds: WEEK_SECONDS } as const,
  },
  {
    key: 'monthly',
    windowId: 'monthly',
    label: 'Monthly included quota',
    period: { kind: 'billing_cycle', unit: 'month' } as const,
  },
] as const);

type OpenCodeWindowKey = (typeof WINDOW_SPECS)[number]['key'];

export interface OpenCodeAccountQuotaNormalizer {
  readonly captureRead: () => number;
  readonly applyRead: (
    input: unknown,
    observedAt: AgentIsoDateTime,
    capturedRevision: number,
  ) => AgentAccountQuotaSnapshot;
  readonly current: () => AgentAccountQuotaSnapshot | null;
}

function invalid(message: string): never {
  throw new TypeError(`OpenCode account quota normalization failed: ${message}`);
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

function canonicalWindow(
  source: OpenCodeNativeUsageWindow,
  specification: (typeof WINDOW_SPECS)[number],
  observedAt: AgentIsoDateTime,
): AgentAccountQuotaWindow {
  return {
    poolId: OPENCODE_GO_ACCOUNT_POOL_ID,
    windowId: specification.windowId,
    label: specification.label,
    allowanceKind: 'included',
    applicability: { kind: 'account' },
    period: specification.period,
    measurement: { kind: 'percentage', usedPercent: source.percent },
    observedAt,
    reset: {
      at: parseAgentIsoDateTime(source.resetsAt),
      precision: 'estimated',
      observedAt,
    },
  };
}

function nativeWindow(
  native: OpenCodeNativeAccountQuotaUsage,
  key: OpenCodeWindowKey,
): OpenCodeNativeUsageWindow | undefined {
  return native.usage[key];
}

function includedAllowance(
  native: OpenCodeNativeAccountQuotaUsage,
): 'allowed' | 'exhausted' | 'unknown' {
  const allowances = WINDOW_SPECS.map(({ key }) => nativeWindow(native, key)).map((window) => window && OPENCODE_QUOTA_STATUS.read(window.status));
  if (allowances.includes('exhausted')) return 'exhausted';
  return allowances.every((allowance) => allowance === 'allowed') ? 'allowed' : 'unknown';
}

function availableSnapshot(
  sourceId: string,
  native: OpenCodeNativeAccountQuotaUsage,
  observedAt: AgentIsoDateTime,
): AgentAccountQuotaSnapshot {
  const windows = WINDOW_SPECS.flatMap((specification) => {
    const source = nativeWindow(native, specification.key);
    return source === undefined ? [] : [canonicalWindow(source, specification, observedAt)];
  });
  const hasAllWindows = WINDOW_SPECS.every(({ key }) => nativeWindow(native, key) !== undefined);
  const completeness = hasAllWindows && !hasOpenCodeAccountQuotaUnmappedFields(native)
    ? 'complete'
    : 'partial';
  return parseAgentAccountQuotaSnapshot({
    schemaVersion: 1,
    sourceId,
    observedAt,
    state: 'available',
    completeness,
    windows,
    allowance: {
      included: includedAllowance(native),
      extra: 'unknown',
      reserve: 'unknown',
    },
  });
}

export function createOpenCodeAccountQuotaNormalizer(input: Readonly<{
  readonly sourceId: string;
}>): OpenCodeAccountQuotaNormalizer {
  const sourceId = input.sourceId;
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
      const timestamp = parseAgentIsoDateTime(observedAt);
      if (capturedRevision !== revision) {
        return current ?? unavailable(sourceId, timestamp);
      }

      const native = parseOpenCodeAccountQuotaUsage(inputValue);
      const snapshot = availableSnapshot(sourceId, native, timestamp);
      revision += 1;
      current = snapshot;
      return snapshot;
    },

    current: () => current,
  });
}
