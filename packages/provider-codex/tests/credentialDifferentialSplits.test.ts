// ------------------------------------------------------------------------------------------------
//                credentialDifferentialSplits.test.ts - Recorded turns replayed with a credential and an ordinary value cut alike across deltas - Dependencies: credentialDifferentialTurns
// ------------------------------------------------------------------------------------------------

import test from 'node:test';

import { plantedDeltaTurnDifferences } from './support/credentialDifferentialTurns.js';
import { assertTurnSweep, deltaSweepName } from './support/credentialTurnSweep.js';

test(deltaSweepName, async () => {
  assertTurnSweep(await plantedDeltaTurnDifferences({ policy: true }));
});
