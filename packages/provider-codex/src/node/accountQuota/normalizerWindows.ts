// ------------------------------------------------------------------------------------------------
//                normalizerWindows.ts - Canonical Codex account quota windows and snapshots - Dependencies: native, normalizerPools
// ------------------------------------------------------------------------------------------------

import {
  parseAgentAccountQuotaSnapshot,
  parseAgentIsoDateTime,
  type AgentAccountQuotaSnapshot,
  type AgentAccountQuotaWindow,
  type AgentAvailableAccountQuotaSnapshot,
  type AgentIsoDateTime,
} from '@agen-ai/agent-protocol';

import type {
  CodexNativeRateLimitSnapshot,
  CodexNativeRateLimitWindow,
} from './native.js';
import type { CodexTextFragment } from '../displayText.js';
import { invalid, opaquePoolId, type NativePool, type NativePoolState } from './normalizerPools.js';

const MAX_CANONICAL_WINDOWS = 64;
const MAX_SAFE_DURATION_SECONDS = Number.MAX_SAFE_INTEGER;

const PLAN_LABELS: Readonly<Record<string, string>> = Object.freeze({
  free: 'Free',
  go: 'Go',
  plus: 'Plus',
  pro: 'Pro',
  prolite: 'Pro Lite',
  team: 'Team',
  self_serve_business_prolite: 'Business Pro Lite',
  self_serve_business_usage_based: 'Business usage based',
  business: 'Business',
  ent26: 'Enterprise',
  enterprise_cbp_automation: 'Enterprise',
  enterprise_cbp_usage_based: 'Enterprise usage based',
  enterprise: 'Enterprise',
  edu: 'Education',
  edu_plus: 'Education Plus',
  edu_pro: 'Education Pro',
});

function windowId(poolId: string, slot: 'primary' | 'secondary'): string {
  return `${poolId}-${slot}`;
}

function displayLabel(nativeLabel: string | null | undefined, fallback: string): string {
  if (
    nativeLabel !== null
    && nativeLabel !== undefined
    && nativeLabel.length > 0
    && nativeLabel.length <= 160
    && nativeLabel.trim() === nativeLabel
    && !/[\u0000-\u001F\u007F-\u009F]/u.test(nativeLabel)
  ) {
    return nativeLabel;
  }
  return fallback;
}

function slotLabel(nativeLabel: string | null | undefined, slot: 'primary' | 'secondary'): string {
  const fallback = slot === 'primary' ? 'Account quota (primary)' : 'Account quota (secondary)';
  const base = displayLabel(nativeLabel, 'Account quota');
  const label = `${base} (${slot})`;
  return label.length <= 160 ? label : fallback;
}

/** Quota subscriptions reuse the normalized labels. Resolve their native part again on every publication. */
export function guardCodexQuotaLabels(snapshot: AgentAccountQuotaSnapshot, guard: (parts: readonly CodexTextFragment[]) => string): AgentAccountQuotaSnapshot {
  if (snapshot.state !== 'available') return snapshot;
  const windows = snapshot.windows.map((window) => {
    const { poolId, windowId: id, label } = window;
    const slot = id === windowId(poolId, 'primary') ? 'primary' : id === windowId(poolId, 'secondary') ? 'secondary' : undefined;
    if (slot === undefined) return window;
    const suffix = ` (${slot})`;
    const shown = guard([label.slice(0, -suffix.length), { literal: suffix }]);
    return shown === label ? window : Object.freeze({ ...window, label: displayLabel(shown, slotLabel(undefined, slot)) });
  });
  return Object.freeze({ ...snapshot, windows: Object.freeze(windows) });
}

function planLabel(planType: string | null | undefined): string | undefined {
  if (planType === undefined || planType === null || planType === 'unknown') return undefined;
  return PLAN_LABELS[planType];
}

function canonicalWindowsByIdentity(
  snapshot: AgentAvailableAccountQuotaSnapshot | null,
): Map<string, AgentAccountQuotaWindow> {
  const result = new Map<string, AgentAccountQuotaWindow>();
  for (const window of snapshot?.windows ?? []) result.set(window.windowId, window);
  return result;
}

function epochMilliseconds(seconds: number, field: string): number {
  if (!Number.isSafeInteger(seconds)) return invalid(`${field} is not a safe integer.`);
  const milliseconds = seconds * 1_000;
  if (!Number.isFinite(milliseconds) || Math.abs(milliseconds) > 8_640_000_000_000_000) {
    return invalid(`${field} is outside the supported date range.`);
  }
  return milliseconds;
}

function isoFromEpochSeconds(seconds: number, field: string): AgentIsoDateTime {
  const date = new Date(epochMilliseconds(seconds, field));
  if (Number.isNaN(date.getTime())) return invalid(`${field} is not a valid date.`);
  return parseAgentIsoDateTime(date.toISOString());
}

function durationSeconds(window: CodexNativeRateLimitWindow, field: string): number | undefined {
  const minutes = window.windowDurationMins;
  if (minutes === undefined || minutes === null) return undefined;
  if (!Number.isSafeInteger(minutes) || minutes <= 0 || minutes > Math.floor(MAX_SAFE_DURATION_SECONDS / 60)) {
    return invalid(`${field}.windowDurationMins is outside the supported range.`);
  }
  return minutes * 60;
}

function percentage(window: CodexNativeRateLimitWindow, field: string): number | undefined {
  if (window.usedPercent === undefined) return undefined;
  if (!Number.isFinite(window.usedPercent) || !Number.isSafeInteger(window.usedPercent) || window.usedPercent < 0) {
    return invalid(`${field}.usedPercent must be a nonnegative finite value.`);
  }
  return window.usedPercent;
}

function previousMeasurementPercent(window: AgentAccountQuotaWindow | undefined): number | undefined {
  return window?.measurement.kind === 'percentage' ? window.measurement.usedPercent : undefined;
}

function previousDurationSeconds(window: AgentAccountQuotaWindow | undefined): number | undefined {
  return window?.period.kind === 'rolling' || window?.period.kind === 'fixed' || window?.period.kind === 'unknown'
    ? window.period.durationSeconds
    : undefined;
}

function canonicalWindow(input: {
  readonly nativeId: string;
  readonly slot: 'primary' | 'secondary';
  readonly nativeWindow: CodexNativeRateLimitWindow;
  readonly nativeSnapshot: CodexNativeRateLimitSnapshot;
  readonly observedAt: AgentIsoDateTime;
  readonly previous?: AgentAccountQuotaWindow;
  readonly observeNow: boolean;
  readonly resetObserveNow: boolean;
}): AgentAccountQuotaWindow {
  const { nativeWindow, nativeSnapshot, nativeId, slot, previous } = input;
  const poolId = opaquePoolId(nativeId);
  const usedPercent = percentage(nativeWindow, `${nativeId}.${slot}`)
    ?? previousMeasurementPercent(previous);
  const reportedDuration = durationSeconds(nativeWindow, `${nativeId}.${slot}`);
  const duration = reportedDuration ?? previousDurationSeconds(previous);
  const resetAt = nativeWindow.resetsAt === undefined || nativeWindow.resetsAt === null
    ? previous?.reset?.at
    : isoFromEpochSeconds(nativeWindow.resetsAt, `${nativeId}.${slot}.resetsAt`);
  const reset = resetAt
    ? Object.freeze({
      at: resetAt,
      precision: 'reported' as const,
      observedAt: input.resetObserveNow ? input.observedAt : (previous?.reset?.observedAt ?? input.observedAt),
    })
    : undefined;
  const period = duration === undefined
    ? Object.freeze({ kind: 'unknown' as const })
    : Object.freeze({ kind: 'unknown' as const, durationSeconds: duration });
  const measurement = usedPercent === undefined
    ? Object.freeze({ kind: 'unknown' as const })
    : Object.freeze({ kind: 'percentage' as const, usedPercent });
  const canonicalLabel = slotLabel(nativeSnapshot.limitName, slot);
  const label = nativeSnapshot.limitName !== null
    && nativeSnapshot.limitName !== undefined
    && nativeSnapshot.limitName.length > 0
    ? canonicalLabel
    : (previous?.label ?? canonicalLabel);

  return Object.freeze({
    poolId,
    windowId: windowId(poolId, slot),
    label,
    allowanceKind: nativeId === 'codex' ? 'included' : 'unknown',
    applicability: nativeId === 'codex' ? { kind: 'account' as const } : { kind: 'unknown' as const },
    period,
    measurement,
    observedAt: input.observeNow ? input.observedAt : (previous?.observedAt ?? input.observedAt),
    ...(reset ? { reset } : {}),
  });
}

function planForPools(pools: readonly NativePool[]): string | undefined {
  const preferred = pools.find((pool) => pool.nativeId === 'codex');
  if (preferred) return planLabel(preferred.snapshot.planType);
  const labels = new Set(pools.map((pool) => planLabel(pool.snapshot.planType)).filter(
    (value): value is string => value !== undefined,
  ));
  return labels.size === 1 ? [...labels][0] : undefined;
}

function maxObservedAt(
  observedAt: AgentIsoDateTime,
  previous: AgentAvailableAccountQuotaSnapshot | null,
): AgentIsoDateTime {
  if (!previous) return observedAt;
  return Date.parse(previous.observedAt) > Date.parse(observedAt) ? previous.observedAt : observedAt;
}

export function canonicalSnapshot(
  sourceId: string,
  pools: readonly NativePoolState[],
  observedAt: AgentIsoDateTime,
  previous: AgentAvailableAccountQuotaSnapshot | null,
  completeness: 'complete' | 'partial',
  resetCredits: AgentAccountQuotaWindow | null,
  included: AgentAvailableAccountQuotaSnapshot['allowance']['included'],
): AgentAvailableAccountQuotaSnapshot {
  const previousWindows = canonicalWindowsByIdentity(previous);
  const windows: AgentAccountQuotaWindow[] = [];
  for (const pool of pools) {
    const poolId = opaquePoolId(pool.nativeId);
    for (const slot of ['primary', 'secondary'] as const) {
      const nativeWindow = pool.snapshot[slot];
      if (!nativeWindow || typeof nativeWindow !== 'object') continue;
      const id = windowId(poolId, slot);
      const prior = previousWindows.get(id);
      const changed = pool.changedSlots.has(slot);
      windows.push(canonicalWindow({
        nativeId: pool.nativeId,
        slot,
        nativeWindow,
        nativeSnapshot: pool.snapshot,
        observedAt,
        previous: prior,
        observeNow: changed || prior === undefined,
        resetObserveNow: pool.changedResetSlots.has(slot) || (changed && prior === undefined),
      }));
    }
  }
  if (resetCredits) windows.push(resetCredits);
  if (windows.length > MAX_CANONICAL_WINDOWS) invalid('normalized response contains too many windows.');
  const snapshotObservedAt = maxObservedAt(observedAt, previous);
  const selectedPlan = planForPools(pools);
  const candidate: AgentAvailableAccountQuotaSnapshot = {
    schemaVersion: 1,
    sourceId,
    state: 'available',
    completeness,
    ...(selectedPlan ? { planLabel: selectedPlan } : {}),
    windows,
    allowance: { included, extra: 'unknown', reserve: 'unknown' },
    observedAt: snapshotObservedAt,
  };
  return candidate;
}

export function parseCanonicalSnapshot(
  candidate: AgentAvailableAccountQuotaSnapshot,
): AgentAvailableAccountQuotaSnapshot {
  return parseAgentAccountQuotaSnapshot(candidate) as AgentAvailableAccountQuotaSnapshot;
}
