// ------------------------------------------------------------------------------------------------
//                cursorSdk142.ts - Synthetic shapes that the paid local recording did not emit
// ------------------------------------------------------------------------------------------------

import type { CursorFixture, CursorSdkFixtureRow } from '../index.js';

export const scriptedTurn = {
  "origin": "synthetic SDK system advertisement, incremental shell output and to-do update",
  "version": "1.4.2",
  "agentId": "agent-fixture",
  "rows": [
    {"source":"message","payload":{"type":"system","subtype":"init","agent_id":"agent-fixture","run_id":"run-fixture","tools":["shell","edit","write","mcp","task","createPlan","updateTodos"]}},
    {"source":"delta","payload":{"type":"tool-call-started","callId":"shell-1","modelCallId":"model-1","toolCall":{"type":"shell","args":{"command":"printf cursor","workingDirectory":"/workspace"}}}},
    {"source":"delta","payload":{"type":"shell-output-delta","event":{"case":"stdout","value":{"data":"cursor\n"}}}},
    {"source":"delta","payload":{"type":"tool-call-completed","callId":"shell-1","modelCallId":"model-1","toolCall":{"type":"shell","args":{"command":"printf cursor","workingDirectory":"/workspace"},"result":{"status":"success","value":{"exitCode":0,"stdout":"cursor\n","stderr":"","executionTime":12,"signal":""}}}}},
    {"source":"message","payload":{"type":"tool_call","agent_id":"agent-fixture","run_id":"run-fixture","call_id":"shell-1","name":"shell","status":"completed","args":{"command":"printf cursor"}}},
    {"source":"delta","payload":{"type":"tool-call-completed","callId":"todo-1","modelCallId":"model-5","toolCall":{"type":"updateTodos","args":{"todos":[{"content":"Check output.txt","status":"inProgress"}]},"result":{"status":"success","value":{"todos":[{"content":"Check output.txt","status":"inProgress"}],"totalCount":1}}}}},
  ] satisfies CursorSdkFixtureRow[],
  "result": {"id":"run-fixture","status":"finished"}
} satisfies CursorFixture;
