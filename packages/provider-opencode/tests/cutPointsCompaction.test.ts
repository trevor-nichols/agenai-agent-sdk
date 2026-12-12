// ------------------------------------------------------------------------------------------------
//                cutPointsCompaction.test.ts - The compaction recording cut after every native event, by every exit (item 4)
// ------------------------------------------------------------------------------------------------

import { testCutPoints } from './support/cutPointTests.js';

testCutPoints({
  compaction: { runs: 1285, applied: 512, channels: 0, commands: 0 },
});
