// ------------------------------------------------------------------------------------------------
//                configurationReads.test.ts - Concurrent configuration reads, the latest-begun deciding what is untraced (item 6, review 18)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter } from './support/configurationScene.js';

test('what a configuration leaves untraced is the latest-begun read\'s: one begun earlier and finished later never replaces it', async () => {
  const scene = openCodeConfigurationScene({ env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.deepEqual(guard.protection(), { status: 'complete' });
    const context = { directory: scene.project, launched: { env: scene.env, cwd: scene.project } };
    // The later read's deadline has passed, so it ends at once with its files untraced; the earlier one reads them all.
    const earlier = guard.observeReports({ configuration: scene.report }, context);
    const later = guard.observeReports({ configuration: scene.report }, { ...context, signal: AbortSignal.abort() });
    await Promise.all([earlier, later]);
    const protection = guard.protection();
    assert.ok(protection.status === 'incomplete' && protection.reasons.includes('configuration_values_untraced'), JSON.stringify(protection));
  } finally {
    scene.dispose();
  }
});
