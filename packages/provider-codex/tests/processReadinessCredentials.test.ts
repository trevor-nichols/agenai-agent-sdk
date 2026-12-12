// ------------------------------------------------------------------------------------------------
//                processReadinessCredentials.test.ts - Codex's reported version reaches readiness without the instance's credentials (D33) - Dependencies: codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { CODEX_RECORDED_APP_SERVER_RELEASE } from '../src/recordedRelease.js';
import { createCodexTestInstance } from './support/codexHarness.js';

const KEY = 'sk-proj-readiness-9c2e5a71';

test('a credential inside the version Codex reports from initialize reaches readiness replaced, advisory included', async (t) => {
  const harness = await createCodexTestInstance({
    configuration: { credentials: { apiKey: KEY } },
    probe: { userAgent: `codex_cli_rs/0.200.0-${KEY} (Mac OS 26.2.0; arm64) iTerm.app/3.6.6` },
  });
  t.after(() => harness.dispose());

  const readiness = await harness.instance.checkReadiness();
  const diagnostics = readiness.diagnostics.data as Record<string, unknown>;

  assert.equal(readiness.status, 'ready');
  assert.equal(readiness.version, '0.200.0-[REDACTED]');
  assert.equal(diagnostics.reportedVersion, '0.200.0-[REDACTED]');
  assert.deepEqual(diagnostics.compatibilityAdvisory, {
    code: 'codex_version_newer_than_recorded',
    message: `Codex 0.200.0-[REDACTED] is newer than ${CODEX_RECORDED_APP_SERVER_RELEASE}, the newest release whose `
      + 'app-server schema this adapter recorded; unrecognized items map to unknown.',
  });
  assert.equal(JSON.stringify(readiness).includes(KEY), false);
});
