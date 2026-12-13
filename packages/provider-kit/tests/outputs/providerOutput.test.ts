// ------------------------------------------------------------------------------------------------
//                providerOutput.test.ts - Public readiness and lifecycle output
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createProviderLifecycleOutput, createProviderReadiness } from '../../src/index.js';

const checkedAt = '2026-11-01T00:00:00Z';

test('readiness wraps a reason code as a canonical reason and preserves the detected version', () => {
  const readiness = createProviderReadiness({
    status: 'unavailable', checkedAt, version: '9.10.0', reasonCode: 'fixture_unavailable', message: 'Native process unavailable',
  });
  assert.equal(readiness.version, '9.10.0');
  assert.deepEqual(readiness.reason, {
    code: 'fixture_unavailable', message: 'Native process unavailable', category: 'unknown', recovery: { kind: 'unknown' },
  });
});

test('the lifecycle projection contains only canonical process fields', () => {
  const output = createProviderLifecycleOutput({
    type: 'process.started', occurredAt: checkedAt, message: 'Ready', diagnostics: { native: 'diagnostic' },
  });
  assert.deepEqual(output, { kind: 'lifecycle', lifecycle: { type: 'process.started', occurredAt: checkedAt, message: 'Ready' } });
});
