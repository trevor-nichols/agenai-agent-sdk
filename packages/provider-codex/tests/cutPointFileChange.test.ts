// ------------------------------------------------------------------------------------------------
//                cutPointFileChange.test.ts - Cut-point completeness of the recorded file-change turn through the public driver - Dependencies: cutPointCases
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { RECORDED_CUT_EVENTS, cutPointReport } from './support/cutPointCases.js';
import { PLANTING_TURNS } from './support/plantedTurns.js';

test('file-change-turn, cut after each native event and ended by each exit, publishes all Codex sent and closes every item', async () => {
  const report = await cutPointReport('file-change-turn', PLANTING_TURNS['file-change-turn']!);
  assert.deepEqual([report.events, report.cases], [86, 430]);
  assert.equal(report.events, RECORDED_CUT_EVENTS['file-change-turn']);
  assert.deepEqual(report.failures, []);
});
