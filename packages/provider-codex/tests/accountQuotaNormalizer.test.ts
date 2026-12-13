// ------------------------------------------------------------------------------------------------
//                accountQuotaNormalizer.test.ts - Recorded Codex 0.151 quota semantics - Dependencies: accountQuota/normalizer
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexAccountQuotaNormalizer } from '../src/node/accountQuota/normalizer.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE as fixture } from './support/accountQuotaNativeServer.js';

const OBSERVED_AT = '2026-09-07T12:00:00.000Z';

function clone<T>(value: T): T {
  return structuredClone(value);
}

function fullNormalizer() {
  const normalizer = createCodexAccountQuotaNormalizer({ sourceId: 'codex-source-1' });
  const snapshot = normalizer.applyRead(fixture.examples.full, OBSERVED_AT, normalizer.captureRead());
  assert.equal(snapshot.state, 'available');
  return normalizer;
}

test('Codex full reads normalize every qualified pool without inferring allowance', () => {
  const normalizer = fullNormalizer();
  const snapshot = normalizer.current();
  assert(snapshot?.state === 'available');

  assert.equal(snapshot.completeness, 'complete');
  assert.equal(snapshot.planLabel, 'Pro');
  assert.deepEqual(snapshot.allowance, {
    included: 'unknown', extra: 'unknown', reserve: 'unknown',
  });
  assert.equal(snapshot.windows.length, 4);
  assert.equal(snapshot.windows[0]?.applicability.kind, 'account');
  assert.equal(snapshot.windows[0]?.allowanceKind, 'included');
  assert.equal(snapshot.windows[0]?.period.kind, 'unknown');
  assert.equal(snapshot.windows[0]?.period.kind === 'unknown' && snapshot.windows[0].period.durationSeconds, 604_800);
  assert.equal(snapshot.windows[1]?.applicability.kind, 'unknown');
  assert.equal(snapshot.windows[1]?.allowanceKind, 'unknown');
  assert.equal(snapshot.windows[1]?.period.kind === 'unknown' && snapshot.windows[1].period.durationSeconds, 18_000);
  assert.equal(snapshot.windows[0]?.measurement.kind === 'percentage' && snapshot.windows[0].measurement.usedPercent, 42);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.windows), true);
  assert.equal(snapshot.windows.some((window) => window.poolId.includes('synthetic')), false);
});

test('Codex sparse notifications update only non-null identified fields', () => {
  const normalizer = fullNormalizer();
  const before = normalizer.current();
  assert(before?.state === 'available');
  const beforeAdditional = before.windows[1];
  const beforeResetObservedAt = before.windows[0]?.reset?.observedAt;

  const result = normalizer.applyNotification(fixture.examples.sparse, '2026-09-07T12:01:00.000Z');
  assert.equal(result.refreshRequired, false);
  assert(result.snapshot?.state === 'available');
  const primary = result.snapshot.windows.find((window) => window.applicability.kind === 'account');
  assert(primary);
  assert.equal(primary.measurement.kind === 'percentage' && primary.measurement.usedPercent, 43);
  assert.equal(primary.period.kind === 'unknown' && primary.period.durationSeconds, 604_800);
  assert.equal(primary.reset?.observedAt, beforeResetObservedAt);
  assert.equal(primary.observedAt, '2026-09-07T12:01:00.000Z');
  assert.deepEqual(result.snapshot.windows[1], beforeAdditional);
  assert.equal(result.snapshot.allowance.included, 'unknown');
});

test("a sparse Codex push keeps the included allowance of Codex's last read even as its percentages fall; the next read decides again", () => {
  const normalizer = createCodexAccountQuotaNormalizer({ sourceId: 'codex-allowance-source' });
  const blocked = normalizer.applyRead({ ...clone(fixture.examples.full), ordinaryUsageAllowed: false }, OBSERVED_AT, normalizer.captureRead());
  assert(blocked.state === 'available');
  assert.equal(blocked.allowance.included, 'exhausted');

  const falling = clone(fixture.examples.sparse) as { rateLimits: { primary: { usedPercent: number } } };
  falling.rateLimits.primary.usedPercent = 0;
  const pushed = normalizer.applyNotification(falling, '2026-09-07T12:01:00.000Z');
  assert.equal(pushed.refreshRequired, false);
  assert(pushed.snapshot?.state === 'available');
  assert.deepEqual(pushed.snapshot.windows[0]?.measurement, { kind: 'percentage', usedPercent: 0 });
  assert.equal(pushed.snapshot.allowance.included, 'exhausted');

  const allowed = normalizer.applyRead({ ...clone(fixture.examples.full), ordinaryUsageAllowed: true }, '2026-09-07T12:02:00.000Z',
    normalizer.captureRead());
  assert(allowed.state === 'available');
  assert.equal(allowed.allowance.included, 'allowed');
});

test('unidentified Codex pushes request a full refresh and cannot guess a pool', () => {
  const normalizer = fullNormalizer();
  const before = normalizer.current();
  const result = normalizer.applyNotification(fixture.examples.unknownPool, '2026-09-07T12:01:00.000Z');
  assert.equal(result.refreshRequired, true);
  assert.strictEqual(result.snapshot, before);
  assert.strictEqual(normalizer.current(), before);
});

test('a full read replaces omitted pools and a stale read cannot overwrite a newer push', () => {
  const normalizer = fullNormalizer();
  const staleRevision = normalizer.captureRead();
  const pushed = normalizer.applyNotification(fixture.examples.sparse, '2026-09-07T12:01:00.000Z').snapshot;
  assert(pushed?.state === 'available');

  const stale = normalizer.applyRead(fixture.examples.full, '2026-09-07T12:02:00.000Z', staleRevision);
  assert.strictEqual(stale, pushed);
  assert.equal(stale.state, 'available');
  const staleAccountWindow = stale.windows.find((window) => window.applicability.kind === 'account');
  assert(staleAccountWindow);
  assert.equal(staleAccountWindow.measurement.kind === 'percentage' && staleAccountWindow.measurement.usedPercent, 43);

  const revision = normalizer.captureRead();
  const replaced = normalizer.applyRead(fixture.examples.noMultiPool, '2026-09-07T12:03:00.000Z', revision);
  assert(replaced.state === 'available');
  assert.equal(replaced.windows.length, 1);
  assert.equal(replaced.windows[0]?.measurement.kind === 'percentage' && replaced.windows[0].measurement.usedPercent, 42);
});

test('native malformed and out-of-range values are rejected without destroying last-good state', () => {
  const normalizer = fullNormalizer();
  const before = normalizer.current();
  const negative = clone(fixture.examples.full);
  const rateLimits = negative.rateLimits as Record<string, unknown>;
  rateLimits.primary = { ...(rateLimits.primary as Record<string, unknown>), usedPercent: -1 };
  assert.throws(
    () => normalizer.applyRead(negative, '2026-09-07T12:01:00.000Z', normalizer.captureRead()),
  );
  assert.strictEqual(normalizer.current(), before);

  const conflict = clone(fixture.examples.full);
  const map = conflict.rateLimitsByLimitId as Record<string, Record<string, unknown>>;
  map.codex = { ...map.codex, limitId: 'different-pool' };
  assert.throws(() => normalizer.applyRead(conflict, '2026-09-07T12:01:00.000Z', normalizer.captureRead()));
  assert.strictEqual(normalizer.current(), before);
});

test('reported percentages above 100 remain values, while native identifiers stay private', () => {
  const input = clone(fixture.examples.noMultiPool);
  const rateLimits = input.rateLimits as Record<string, unknown>;
  rateLimits.primary = { ...(rateLimits.primary as Record<string, unknown>), usedPercent: 125 };
  const normalizer = createCodexAccountQuotaNormalizer({ sourceId: 'codex-source-2' });
  const snapshot = normalizer.applyRead(input, OBSERVED_AT, normalizer.captureRead());
  assert(snapshot.state === 'available');
  assert.equal(snapshot.windows[0]?.measurement.kind === 'percentage' && snapshot.windows[0].measurement.usedPercent, 125);
  assert.equal(snapshot.windows[0]?.poolId.includes('codex'), true);
  assert.equal(snapshot.windows[0]?.poolId.includes('synthetic-model-pool'), false);
  assert.equal(snapshot.windows[0]?.windowId.includes('codex'), true);
  assert.equal(snapshot.windows[0]?.windowId.includes('synthetic-model-pool'), false);
});

test('exact optional native metadata may be omitted and a reset-credit count has no monetary meaning', () => {
  const normalizer = createCodexAccountQuotaNormalizer({ sourceId: 'codex-minimal-source' });
  const initial = normalizer.applyRead({
    rateLimits: { limitId: 'codex', primary: { usedPercent: 0 } },
    rateLimitResetCredits: { availableCount: 2 },
  }, OBSERVED_AT, normalizer.captureRead());
  assert(initial.state === 'available');
  assert.deepEqual(initial.windows[0]?.measurement, { kind: 'percentage', usedPercent: 0 });
  assert.deepEqual(initial.windows[0]?.period, { kind: 'unknown' });
  assert.equal(initial.windows[0]?.reset, undefined);
  assert.deepEqual(initial.windows[1]?.measurement, { kind: 'quantity', unit: 'reset_credit', remaining: 2 });
  const pushed = normalizer.applyNotification({ rateLimits: { limitId: 'codex', primary: { usedPercent: 5 } } },
    '2026-09-07T12:01:00.000Z').snapshot;
  assert(pushed?.state === 'available');
  assert.deepEqual(pushed.windows[1], initial.windows[1]);
  const replaced = normalizer.applyRead({ rateLimits: { limitId: 'codex', primary: { usedPercent: 6 } } },
    '2026-09-07T12:02:00.000Z', normalizer.captureRead());
  assert(replaced.state === 'available');
  assert.equal(replaced.windows.length, 1);
});

test('a newer Codex read with an unknown rate-limit field or plan type is kept as a partial snapshot', () => {
  const extraField = clone(fixture.examples.noMultiPool);
  (extraField.rateLimits as Record<string, unknown>).weeklyResetPolicy = 'rolling';
  const unknownPlan = clone(fixture.examples.noMultiPool);
  (unknownPlan.rateLimits as Record<string, unknown>).planType = 'galaxy_unlimited';

  for (const [label, input] of [['extra field', extraField], ['unknown plan', unknownPlan]] as const) {
    const normalizer = createCodexAccountQuotaNormalizer({ sourceId: `codex-tolerant-${label.replace(' ', '-')}` });
    const snapshot = normalizer.applyRead(input, OBSERVED_AT, normalizer.captureRead());
    assert(snapshot.state === 'available', label);
    assert.equal(snapshot.completeness, 'partial', label);
    assert.equal(snapshot.windows[0]?.measurement.kind === 'percentage' && snapshot.windows[0].measurement.usedPercent, 42, label);
    assert.equal(JSON.stringify(snapshot).includes('weeklyResetPolicy'), false, label);
    assert.equal(snapshot.planLabel, label === 'extra field' ? 'Pro' : undefined, label);
  }
});
