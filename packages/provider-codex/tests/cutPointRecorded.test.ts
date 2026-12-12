// ------------------------------------------------------------------------------------------------
//                cutPointRecorded.test.ts - Cut-point completeness of the recorded Codex turns through the public driver - Dependencies: cutPointCases
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { EXIT_KINDS } from './support/cutPointPlay.js';
import { RECORDED_CUT_EVENTS, cutPointReport } from './support/cutPointCases.js';
import { PLANTING_TURNS } from './support/plantedTurns.js';

test('every recorded turn the tests replay is cut', () => {
  assert.deepEqual(EXIT_KINDS, ['crash', 'cancel', 'interrupt', 'close', 'end']);
  assert.deepEqual(Object.keys(RECORDED_CUT_EVENTS).sort(), Object.keys(PLANTING_TURNS).sort());
});

for (const [name, cases] of [['native-subagent-turn', 140], ['runtime-events approval', 110], ['runtime-events question', 15]] as const) {
  test(`${name}, cut after each native event and ended by each exit, publishes all Codex sent and closes every item but a running subagent's`, async () => {
    const report = await cutPointReport(name, PLANTING_TURNS[name]!);
    assert.deepEqual([report.events, report.cases], [RECORDED_CUT_EVENTS[name], cases]);
    assert.deepEqual(report.failures, []);
  });
}
