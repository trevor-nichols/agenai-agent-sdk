// ------------------------------------------------------------------------------------------------
//                probeOwnership.test.ts - The instance owns every probe it starts - Dependencies: seamsInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createScriptedCodexProcess } from '../src/testing/index.js';
import { waitUntil } from './support/providerExecutionReader.js';
import { createSeamsInstance, recordedCodex } from './support/seamsInstance.js';

test('an aborted readiness check stops waiting for its probe at once', async () => {
  const fixture = await createSeamsInstance({
    options: { limits: { processStartTimeoutMs: 20_000 } },
    codex: (purpose) => purpose === 'probe' ? createScriptedCodexProcess([], () => {}) : undefined,
  });
  try {
    const controller = new AbortController();
    const started = Date.now();
    const check = Promise.resolve(fixture.instance.checkReadiness({ signal: controller.signal }));
    setTimeout(() => controller.abort(new Error('readiness-check-aborted')), 50);
    await assert.rejects(check, /readiness-check-aborted/u);
    assert.ok(Date.now() - started < 5_000, 'the check waited out its probe');
  } finally {
    await fixture.dispose();
  }
});

test('a probe that survives its termination is closed by dispose', async () => {
  const probe = recordedCodex();
  const release = probe.ignoreShutdown();
  const reasons: string[] = [];
  const fixture = await createSeamsInstance({
    options: {
      onDiagnostic: ({ reasonCode }) => { reasons.push(reasonCode); },
      limits: { processStartTimeoutMs: 300, terminationGracePeriodMs: 5, terminationKillWaitMs: 5 },
    },
    codex: (purpose, index) => purpose === 'probe' && index === 0 ? probe : undefined,
  });
  try {
    assert.equal((await fixture.instance.checkReadiness()).status, 'ready');
    // The probe's own close has given up on it: only its owner can still end it.
    await waitUntil(() => reasons.includes('codex_app_server_shutdown_timeout'), "the probe's failed termination", 5_000);
    await delay(50);
    assert.equal(probe.killed(), false, 'the probe outlived its termination');
  } finally {
    release();
    await fixture.dispose();
  }
  assert.equal(probe.killed(), true, 'dispose terminated the probe it owned');
});
