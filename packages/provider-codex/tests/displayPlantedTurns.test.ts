// ------------------------------------------------------------------------------------------------
//                displayPlantedTurns.test.ts - Global coverage of the whole-turn partitions and recorded baseline replays - Dependencies: credentialDifferentialTurns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { expectedWholeTurnCaseKeys, plantedWholeTurnDifferences, recordedTurnBaselines, type turnDifference, WHOLE_TURN_PARTS } from './support/credentialDifferentialTurns.js';
import { wholeTurnSweep } from './support/credentialTurnSweep.js';

test('the whole-turn partitions cover the original paired planting matrix exactly once', () => {
  const assigned = WHOLE_TURN_PARTS.flatMap((part) => expectedWholeTurnCaseKeys(part));
  const original = expectedWholeTurnCaseKeys();
  assert.deepEqual(assigned, original);
  assert.equal(new Set(assigned).size, original.length);
});

test('a named whole-turn partition rejects replay results from another partition', async () => {
  const compare: typeof turnDifference = async ({ name }) => ({ name, problems: [], refused: [], completed: true });
  const execute: typeof plantedWholeTurnDifferences = (input, part) => plantedWholeTurnDifferences(input, part, compare);
  for (const kind of ['plain', 'chunks'] as const) {
    for (const part of WHOLE_TURN_PARTS) await wholeTurnSweep(kind, part, execute).run();

    const misroute: typeof execute = (input) => execute(input, 3);
    const fourth = wholeTurnSweep(kind, 4, misroute);
    assert.match(fourth.name, /\(part 4 of 4\)$/u);
    await assert.rejects(fourth.run(), /whole-turn part 4 completed the wrong number of cases/u);
    await assert.rejects(wholeTurnSweep(kind, 2, misroute).run(), /whole-turn part 2 completed a different case at index 0/u);
  }
});

test('every recorded turn matches an unplanted replay with no configured credential', async () => {
  const found = await recordedTurnBaselines();
  assert.equal(found.length, 4);
  assert.deepEqual(found.map(({ name, problems, completed }) => [name, problems, completed]), [
    ['native-subagent-turn', [], true], ['file-change-turn', [], true], ['runtime-events approval', [], true], ['runtime-events question', [], true],
  ]);
});
