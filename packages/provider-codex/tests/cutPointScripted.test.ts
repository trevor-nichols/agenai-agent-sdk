// ------------------------------------------------------------------------------------------------
//                cutPointScripted.test.ts - Cut-point completeness of a scripted Codex turn through the public driver - Dependencies: cutPointCases
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { cutPointReport } from './support/cutPointCases.js';
import { CUT_POINT_TURN } from './support/cutPointRecording.js';

test('a turn cut after each native event and ended by each exit publishes all Codex sent and closes every item but a running subagent\'s', async () => {
  const report = await cutPointReport('scripted', CUT_POINT_TURN);
  assert.deepEqual([report.events, report.cases], [26, 130]);
  assert.deepEqual(report.failures, []);
});
