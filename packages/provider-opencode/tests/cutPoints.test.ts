// ------------------------------------------------------------------------------------------------
//                cutPoints.test.ts - The turn recordings cut after every native event, by every exit, publish what they received (item 4)
// ------------------------------------------------------------------------------------------------

import { testCutPoints } from './support/cutPointTests.js';

testCutPoints({
  'native-turn': { runs: 490, applied: 291, channels: 850, commands: 330 },
  'plan-agent': { runs: 195, applied: 114, channels: 80, commands: 0 },
  'model-variant': { runs: 125, applied: 66, channels: 135, commands: 0 },
  'execution-failures': { runs: 55, applied: 24, channels: 0, commands: 0 },
  'image-and-skill': { runs: 265, applied: 153, channels: 215, commands: 0 },
});
