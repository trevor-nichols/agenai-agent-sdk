// ------------------------------------------------------------------------------------------------
//                cutPointsSubagents.test.ts - The subagent recordings cut after every native event, by every exit (item 4)
// ------------------------------------------------------------------------------------------------

import { testCutPoints } from './support/cutPointTests.js';

testCutPoints({
  'nested-subagents-interrupt': { runs: 430, applied: 255, channels: 350, commands: 270 },
  'todos-mcp-question-subagent': { runs: 575, applied: 342, channels: 200, commands: 0 },
});
