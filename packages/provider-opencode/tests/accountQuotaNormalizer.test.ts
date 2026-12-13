// ------------------------------------------------------------------------------------------------
//                accountQuotaNormalizer.test.ts - Qualified OpenCode Go quota semantics
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { parseAgentIsoDateTime } from '@agen-ai/agent-protocol';

import {
  OpenCodeAccountQuotaNativeError,
  OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES,
  parseOpenCodeAccountQuotaUsage,
} from '../src/node/accountQuota/native.js';
import {
  createOpenCodeAccountQuotaNormalizer,
} from '../src/node/accountQuota/normalizer.js';

type Fixture = {
  readonly examples: {
    readonly usage: Record<string, unknown>;
  };
};

const fixture = JSON.parse(readFileSync(new URL(
  '../fixtures/account-quota/opencode.json',
  import.meta.url,
), 'utf8')) as Fixture;

const OBSERVED_AT = parseAgentIsoDateTime('2026-09-07T12:00:00.000Z');
const LATER_OBSERVED_AT = parseAgentIsoDateTime('2026-09-07T12:01:00.000Z');

function clone<T>(value: T): T {
  return structuredClone(value);
}

function usageInput(): Record<string, unknown> {
  return clone(fixture.examples.usage);
}

function availableSnapshot() {
  const normalizer = createOpenCodeAccountQuotaNormalizer({ sourceId: 'opencode-source-1' });
  const snapshot = normalizer.applyRead(usageInput(), OBSERVED_AT, normalizer.captureRead());
  assert.equal(snapshot.state, 'available');
  return { normalizer, snapshot };
}

test('OpenCode Go maps all three usage windows and preserves exact status facts', () => {
  const { snapshot } = availableSnapshot();
  assert(snapshot.state === 'available');
  assert.equal(snapshot.completeness, 'complete');
  assert.equal(snapshot.accountLabel, undefined);
  assert.equal(snapshot.planLabel, undefined);
  assert.deepEqual(snapshot.allowance, {
    included: 'exhausted',
    extra: 'unknown',
    reserve: 'unknown',
  });
  assert.deepEqual(snapshot.windows.map(({ poolId, windowId }) => ({ poolId, windowId })), [
    { poolId: 'opencode-go-account', windowId: 'rolling' },
    { poolId: 'opencode-go-account', windowId: 'weekly' },
    { poolId: 'opencode-go-account', windowId: 'monthly' },
  ]);

  const rolling = snapshot.windows[0]!;
  assert.deepEqual(rolling.applicability, { kind: 'account' });
  assert.equal(rolling.allowanceKind, 'included');
  assert.deepEqual(rolling.period, { kind: 'rolling' });
  assert.deepEqual(rolling.measurement, { kind: 'percentage', usedPercent: 24 });
  assert.deepEqual(rolling.reset, {
    at: '2026-09-07T22:00:00.000Z',
    precision: 'estimated',
    observedAt: OBSERVED_AT,
  });

  assert.deepEqual(snapshot.windows[1]?.period, { kind: 'fixed', durationSeconds: 604_800 });
  assert.deepEqual(snapshot.windows[2]?.period, { kind: 'billing_cycle', unit: 'month' });
  assert.equal(snapshot.windows[1]?.measurement.kind === 'percentage'
    && snapshot.windows[1].measurement.usedPercent, 100);
  assert.equal(snapshot.windows[2]?.measurement.kind === 'percentage'
    && snapshot.windows[2].measurement.usedPercent, 41);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.windows), true);
});

test('a complete all-ok response is allowed while extra and reserve remain unknown', () => {
  const input = usageInput();
  const usage = input.usage as Record<string, Record<string, unknown>>;
  for (const window of Object.values(usage)) window.status = 'ok';
  const normalizer = createOpenCodeAccountQuotaNormalizer({ sourceId: 'opencode-ok-source' });
  const snapshot = normalizer.applyRead(input, OBSERVED_AT, normalizer.captureRead());
  assert(snapshot.state === 'available');
  assert.equal(snapshot.allowance.included, 'allowed');
  assert.equal(snapshot.allowance.extra, 'unknown');
  assert.equal(snapshot.allowance.reserve, 'unknown');
});

test('rolling duration stays unknown and weekly/monthly periods retain qualified semantics', () => {
  const { snapshot } = availableSnapshot();
  assert(snapshot.state === 'available');
  assert.equal(snapshot.windows[0]?.period.kind === 'rolling'
    && 'durationSeconds' in snapshot.windows[0].period, false);
  assert.deepEqual(snapshot.windows[1]?.period, { kind: 'fixed', durationSeconds: 604_800 });
  assert.deepEqual(snapshot.windows[2]?.period, { kind: 'billing_cycle', unit: 'month' });
  assert.equal(snapshot.windows[0]?.startsAt, undefined);
  assert.equal(snapshot.windows[1]?.startsAt, undefined);
});

test('missing windows are a partial replacement and do not retain an old full response', () => {
  const { normalizer } = availableSnapshot();
  const replacement = normalizer.applyRead({
    usage: {
      rolling: {
        status: 'ok',
        percent: 1,
        resetsAt: '2026-09-07T22:00:00.000Z',
      },
    },
  }, LATER_OBSERVED_AT, normalizer.captureRead());
  assert(replacement.state === 'available');
  assert.equal(replacement.completeness, 'partial');
  assert.equal(replacement.windows.length, 1);
  assert.equal(replacement.allowance.included, 'unknown');
});

test('additive hosted fields are bounded, discarded and make completeness partial', () => {
  const input = usageInput();
  input.future_backend_field = {
    private_account_id: 'account-secret-sentinel',
    endpoint: 'https://private.invalid',
  };
  const usage = input.usage as Record<string, Record<string, unknown>>;
  usage.rolling.future_window_field = 'future-sentinel';
  const parsed = parseOpenCodeAccountQuotaUsage(input);
  assert.equal(JSON.stringify(parsed).includes('sentinel'), false);

  const normalizer = createOpenCodeAccountQuotaNormalizer({ sourceId: 'opencode-additive-source' });
  const snapshot = normalizer.applyRead(input, OBSERVED_AT, normalizer.captureRead());
  assert(snapshot.state === 'available');
  assert.equal(snapshot.completeness, 'partial');
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes('account-secret-sentinel'), false);
  assert.equal(serialized.includes('private.invalid'), false);
  assert.equal(serialized.includes('future-sentinel'), false);
});

test('native admission inspects descriptors before serialization and never invokes getters or toJSON', () => {
  const withGetter = usageInput();
  let getterInvoked = false;
  Object.defineProperty(withGetter, 'futureGetter', {
    enumerable: true,
    get() {
      getterInvoked = true;
      return 'getter-sentinel';
    },
  });
  assert.throws(
    () => parseOpenCodeAccountQuotaUsage(withGetter),
    OpenCodeAccountQuotaNativeError,
  );
  assert.equal(getterInvoked, false);

  const withToJson = usageInput();
  let toJsonInvoked = false;
  Object.defineProperty(withToJson, 'toJSON', {
    enumerable: true,
    value() {
      toJsonInvoked = true;
      return {};
    },
  });
  assert.throws(
    () => parseOpenCodeAccountQuotaUsage(withToJson),
    OpenCodeAccountQuotaNativeError,
  );
  assert.equal(toJsonInvoked, false);
});

test('native admission rejects non-JSON values and hidden own properties', () => {
  const invalidValues: readonly unknown[] = [
    undefined,
    () => undefined,
    Symbol('invalid'),
    1n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ];
  for (const value of invalidValues) {
    const input = usageInput();
    Object.defineProperty(input, 'futureValue', { enumerable: true, value });
    assert.throws(
      () => parseOpenCodeAccountQuotaUsage(input),
      OpenCodeAccountQuotaNativeError,
    );
  }

  const hidden = usageInput();
  Object.defineProperty(hidden, 'futureHidden', {
    enumerable: false,
    value: 'hidden-sentinel',
  });
  assert.throws(
    () => parseOpenCodeAccountQuotaUsage(hidden),
    OpenCodeAccountQuotaNativeError,
  );
});

test('valid percentages remain bounded and rate-limited status does not deny ordinary execution', () => {
  const input = usageInput();
  const usage = input.usage as Record<string, Record<string, unknown>>;
  usage.rolling.percent = 100;
  usage.weekly.percent = 100;
  usage.monthly.percent = 100;
  const normalizer = createOpenCodeAccountQuotaNormalizer({ sourceId: 'opencode-exhausted-source' });
  const snapshot = normalizer.applyRead(input, OBSERVED_AT, normalizer.captureRead());
  assert(snapshot.state === 'available');
  assert.equal(snapshot.allowance.included, 'exhausted');
  assert.deepEqual(snapshot.allowance, {
    included: 'exhausted',
    extra: 'unknown',
    reserve: 'unknown',
  });
});

test('malformed and oversized responses fail without replacing the last-good state', () => {
  const { normalizer, snapshot: before } = availableSnapshot();
  const malformed = usageInput();
  (malformed.usage as Record<string, Record<string, unknown>>).rolling.percent = -1;
  assert.throws(
    () => normalizer.applyRead(malformed, LATER_OBSERVED_AT, normalizer.captureRead()),
    OpenCodeAccountQuotaNativeError,
  );
  assert.strictEqual(normalizer.current(), before);

  const oversized = {
    ...usageInput(),
    future_backend_field: 'x'.repeat(OPENCODE_ACCOUNT_QUOTA_NATIVE_MAX_BYTES),
  };
  assert.throws(
    () => normalizer.applyRead(oversized, LATER_OBSERVED_AT, normalizer.captureRead()),
    OpenCodeAccountQuotaNativeError,
  );
  assert.strictEqual(normalizer.current(), before);
});

test('a stale captured read cannot overwrite a newer accepted read, including malformed input', () => {
  const normalizer = createOpenCodeAccountQuotaNormalizer({ sourceId: 'opencode-race-source' });
  const capturedRevision = normalizer.captureRead();
  const newer = normalizer.applyRead(usageInput(), OBSERVED_AT, capturedRevision);
  const stale = normalizer.applyRead({ usage: { rolling: { percent: -1 } } }, LATER_OBSERVED_AT, capturedRevision);
  assert.strictEqual(stale, newer);
  assert.strictEqual(normalizer.current(), newer);
});
