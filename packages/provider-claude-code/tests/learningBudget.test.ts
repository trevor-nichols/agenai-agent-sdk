// ------------------------------------------------------------------------------------------------
//                learningBudget.test.ts - The learning budget counts waiting on reads, never Claude Code's start (checklist 6)
// ------------------------------------------------------------------------------------------------
// An opening's reads (the files before Claude starts, Claude's report after its handshake) share one
// budget. A slow start or handshake between them draws nothing from it, so reads that answer at once
// finish, with no warning, however long Claude took to start.

import assert from 'node:assert/strict';
import test from 'node:test';

import { openTestInstance, openTestSession } from './support/harness.js';

test('a handshake slower than the whole budget leaves the reads after it their budget: no credentials_unsettled diagnostic', { timeout: 30_000 }, async (t) => {
  const { instance, directory, diagnostics } = await openTestInstance(t, ['structured-output'], { limits: { credentialReadMs: 1_500 } }, {
    holdReads: (action) => (action === 'initializationResult' ? new Promise<void>((resolve) => { setTimeout(resolve, 2_500); }) : undefined),
  });
  const { session } = await openTestSession(instance, directory);
  await session.close({ reason: 'shutdown' });
  assert.deepEqual(diagnostics.map((entry) => (entry as { reasonCode?: string }).reasonCode).filter((code) => code === 'claude_code_credentials_unsettled'), []);
});
