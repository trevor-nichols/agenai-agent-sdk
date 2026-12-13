// ------------------------------------------------------------------------------------------------
//             normalizer.ts - Codex account quota provider boundary
// ------------------------------------------------------------------------------------------------

import {
  parseAgentAccountQuotaSnapshot,
  parseAgentIsoDateTime,
  type AgentAccountQuotaSnapshot,
  type AgentAccountQuotaWindow,
  type AgentAvailableAccountQuotaSnapshot,
} from '@agen-ai/agent-protocol';

import {
  parseCodexRateLimitsReadResponse,
  parseCodexRateLimitsUpdatedNotification,
} from './native.js';
import {
  fullPoolStates,
  invalid,
  mergeSparsePool,
  nativePoolEntries,
  opaquePoolId,
  type NativePoolState,
} from './normalizerPools.js';
import { canonicalSnapshot, parseCanonicalSnapshot } from './normalizerWindows.js';

export interface CodexAccountQuotaNotificationResult {
  readonly snapshot: AgentAccountQuotaSnapshot | null;
  readonly refreshRequired: boolean;
}

export interface CodexAccountQuotaNormalizer {
  readonly captureRead: () => number;
  readonly applyRead: (
    input: unknown,
    observedAt: unknown,
    capturedRevision: number,
  ) => AgentAccountQuotaSnapshot;
  readonly applyNotification: (
    input: unknown,
    observedAt: unknown,
  ) => CodexAccountQuotaNotificationResult;
  readonly current: () => AgentAccountQuotaSnapshot | null;
}

/** Codex's own verdict on ordinary included usage; Codex rules out inferring it from percentages or reset times. */
function includedAllowance(allowed: boolean | null | undefined): AgentAvailableAccountQuotaSnapshot['allowance']['included'] {
  if (allowed === true) return 'allowed';
  if (allowed === false) return 'exhausted';
  return 'unknown';
}

function readRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    return invalid('capturedRevision must be a nonnegative safe integer.');
  }
  return value;
}

export function createCodexAccountQuotaNormalizer(input: {
  readonly sourceId: string;
}): CodexAccountQuotaNormalizer {
  const sourceId = input.sourceId;
  parseAgentAccountQuotaSnapshot({
    schemaVersion: 1, sourceId, state: 'temporarily_unavailable',
    observedAt: parseAgentIsoDateTime('1970-01-01T00:00:00.000Z'),
  });
  let revision = 0;
  let nativePools: Map<string, NativePoolState> = new Map();
  let snapshot: AgentAccountQuotaSnapshot | null = null;
  let resetCredits: AgentAccountQuotaWindow | null = null;

  function currentAvailable(): AgentAvailableAccountQuotaSnapshot | null {
    return snapshot?.state === 'available' ? snapshot : null;
  }

  function captureRead(): number {
    return revision;
  }

  function applyRead(inputValue: unknown, observedAtValue: unknown, capturedRevision: number): AgentAccountQuotaSnapshot {
    const observedAt = parseAgentIsoDateTime(observedAtValue);
    readRevision(capturedRevision);
    if (capturedRevision !== revision) {
      if (snapshot === null) invalid('stale read has no current snapshot.');
      return snapshot;
    }
    const response = parseCodexRateLimitsReadResponse(inputValue);
    const pools = nativePoolEntries(response);
    const nextResetCredits: AgentAccountQuotaWindow | null = response.rateLimitResetCredits ? {
      poolId: 'reset-credits', windowId: 'available', label: 'Reset credits',
      allowanceKind: 'unknown', applicability: { kind: 'account' }, period: { kind: 'unknown' },
      measurement: { kind: 'quantity', unit: 'reset_credit', remaining: response.rateLimitResetCredits.availableCount },
      observedAt,
    } : null;
    const candidate = parseCanonicalSnapshot(canonicalSnapshot(sourceId, fullPoolStates(pools), observedAt, null,
      response.partial ? 'partial' : 'complete', nextResetCredits, includedAllowance(response.ordinaryUsageAllowed)));
    nativePools = new Map(pools.map((pool) => [
      opaquePoolId(pool.nativeId),
      Object.freeze({
        ...pool,
        changedSlots: new Set<'primary' | 'secondary'>(),
        changedResetSlots: new Set<'primary' | 'secondary'>(),
      }),
    ]));
    snapshot = candidate;
    resetCredits = nextResetCredits;
    revision += 1;
    return snapshot;
  }

  function applyNotification(inputValue: unknown, observedAtValue: unknown): CodexAccountQuotaNotificationResult {
    const observedAt = parseAgentIsoDateTime(observedAtValue);
    const notification = parseCodexRateLimitsUpdatedNotification(inputValue);
    const update = notification.rateLimits;
    const nativeId = update.limitId;
    if (nativeId === undefined || nativeId === null || nativeId.length === 0) {
      revision += 1;
      return Object.freeze({ snapshot, refreshRequired: true });
    }
    const poolId = opaquePoolId(nativeId);
    const previous = nativePools.get(poolId);
    if (!previous || !currentAvailable()) {
      revision += 1;
      return Object.freeze({ snapshot, refreshRequired: true });
    }
    const merge = mergeSparsePool(previous, update);
    const nextPools = new Map(nativePools);
    nextPools.set(poolId, merge);
    const states = [...nextPools.values()].sort((left, right) => {
      if (left.nativeId === 'codex') return -1;
      if (right.nativeId === 'codex') return 1;
      return left.nativeId.localeCompare(right.nativeId);
    });
    const previousAvailable = currentAvailable();
    if (!previousAvailable) return Object.freeze({ snapshot, refreshRequired: true });
    const candidate = parseCanonicalSnapshot(
      canonicalSnapshot(sourceId, states, observedAt, previousAvailable, previousAvailable.completeness, resetCredits,
        previousAvailable.allowance.included),
    );
    nativePools = new Map([...nextPools.entries()].map(([id, pool]) => [
      id,
      Object.freeze({
        ...pool,
        changedSlots: new Set<'primary' | 'secondary'>(),
        changedResetSlots: new Set<'primary' | 'secondary'>(),
      }),
    ]));
    snapshot = candidate;
    revision += 1;
    return Object.freeze({ snapshot, refreshRequired: false });
  }

  return Object.freeze({
    captureRead,
    applyRead,
    applyNotification,
    current: () => snapshot,
  });
}
