// ------------------------------------------------------------------------------------------------
//                normalizerPools.ts - Codex native quota pool identity, entries and sparse merges - Dependencies: native
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import {
  type parseCodexRateLimitsReadResponse,
  type CodexNativeRateLimitSnapshot,
  type CodexNativeRateLimitWindow,
} from './native.js';

const MAX_NATIVE_POOL_COUNT = 64;

const SNAPSHOT_FIELDS = [
  'limitId', 'limitName', 'primary', 'secondary', 'credits',
  'individualLimit', 'spendControlReached', 'planType', 'rateLimitReachedType',
] as const;

export interface NativePool {
  readonly nativeId: string;
  readonly snapshot: CodexNativeRateLimitSnapshot;
}

export interface NativePoolState extends NativePool {
  readonly changedSlots: ReadonlySet<'primary' | 'secondary'>;
  readonly changedResetSlots: ReadonlySet<'primary' | 'secondary'>;
}

export function invalid(message: string): never {
  throw new RangeError(`Codex account quota normalization failed: ${message}`);
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function opaquePoolId(nativeId: string): string {
  const digest = createHash('sha256')
    .update('agenai/codex/account-quota/pool/', 'utf8')
    .update(nativeId, 'utf8')
    .digest('hex');
  return `codex-pool-${digest}`;
}

function nativeSnapshotFingerprint(snapshot: CodexNativeRateLimitSnapshot, effectiveId: string): string {
  // The map may omit the nested ID while the top-level mirror includes it. IDs
  // are identity metadata here, so compare both forms using the effective ID.
  return JSON.stringify({ ...snapshot, limitId: effectiveId });
}

function sameNativeSnapshot(
  left: CodexNativeRateLimitSnapshot,
  right: CodexNativeRateLimitSnapshot,
  effectiveId: string,
): boolean {
  return nativeSnapshotFingerprint(left, effectiveId) === nativeSnapshotFingerprint(right, effectiveId);
}

export function nativePoolEntries(input: ReturnType<typeof parseCodexRateLimitsReadResponse>): readonly NativePool[] {
  const pools = new Map<string, NativePool>();

  const add = (snapshot: CodexNativeRateLimitSnapshot, mapKey?: string): void => {
    const nestedId = snapshot.limitId;
    if (mapKey !== undefined && nestedId !== null && nestedId !== undefined && nestedId !== mapKey) {
      invalid('rateLimitsByLimitId key conflicts with its nested limitId.');
    }
    const nativeId = mapKey ?? nestedId ?? undefined;
    if (nativeId === undefined) return;
    const previous = pools.get(nativeId);
    if (previous && !sameNativeSnapshot(previous.snapshot, snapshot, nativeId)) {
      invalid('duplicate native pool entries conflict.');
    }
    if (!previous) pools.set(nativeId, { nativeId, snapshot });
  };

  const map = input.rateLimitsByLimitId;
  if (map && isObject(map)) {
    for (const [key, snapshot] of Object.entries(map)) add(snapshot, key);
  }
  add(input.rateLimits);

  if (pools.size === 0) invalid('full response contains no identified pools.');
  if (pools.size > MAX_NATIVE_POOL_COUNT) invalid('full response contains too many pools.');

  return Object.freeze([...pools.values()].sort((left, right) => {
    if (left.nativeId === 'codex') return -1;
    if (right.nativeId === 'codex') return 1;
    return left.nativeId.localeCompare(right.nativeId);
  }));
}

export function fullPoolStates(pools: readonly NativePool[]): readonly NativePoolState[] {
  return Object.freeze(pools.map((pool) => Object.freeze({
    ...pool,
    changedSlots: new Set<'primary' | 'secondary'>(
      (['primary', 'secondary'] as const).filter((slot) => pool.snapshot[slot] !== null && pool.snapshot[slot] !== undefined),
    ),
    changedResetSlots: new Set<'primary' | 'secondary'>(
      (['primary', 'secondary'] as const).filter((slot) => {
        const window = pool.snapshot[slot];
        return window !== null && window !== undefined
          && window.resetsAt !== null && window.resetsAt !== undefined;
      }),
    ),
  })));
}

function mergedWindow(
  previous: CodexNativeRateLimitWindow | null,
  update: CodexNativeRateLimitWindow,
): CodexNativeRateLimitWindow {
  return Object.freeze({
    usedPercent: update.usedPercent,
    windowDurationMins: update.windowDurationMins ?? previous?.windowDurationMins ?? null,
    resetsAt: update.resetsAt ?? previous?.resetsAt ?? null,
  });
}

export function mergeSparsePool(previous: NativePoolState, update: CodexNativeRateLimitSnapshot): NativePoolState {
  const changedSlots = new Set<'primary' | 'secondary'>();
  const changedResetSlots = new Set<'primary' | 'secondary'>();
  const next: Record<string, unknown> = { ...previous.snapshot };
  for (const field of SNAPSHOT_FIELDS) {
    if (field === 'limitId' || field === 'primary' || field === 'secondary') continue;
    if (!Object.hasOwn(update, field)) continue;
    const value = update[field];
    if (value === undefined || value === null) continue;
    next[field] = value;
  }
  for (const slot of ['primary', 'secondary'] as const) {
    if (!Object.hasOwn(update, slot)) continue;
    const value = update[slot];
    if (!value || typeof value !== 'object') continue;
    const merged = mergedWindow(previous.snapshot[slot], value);
    changedSlots.add(slot);
    if (value.resetsAt !== undefined && value.resetsAt !== null) changedResetSlots.add(slot);
    next[slot] = merged;
  }
  const snapshot = Object.freeze(next) as CodexNativeRateLimitSnapshot;
  return Object.freeze({ nativeId: previous.nativeId, snapshot, changedSlots, changedResetSlots });
}
