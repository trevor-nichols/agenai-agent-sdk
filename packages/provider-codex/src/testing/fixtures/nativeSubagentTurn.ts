// ------------------------------------------------------------------------------------------------
//                nativeSubagentTurn.ts - Synthetic codex-cli 0.167.2 schema-shaped turn with a subagent, MCP, hooks, an image and an approval
// ------------------------------------------------------------------------------------------------

// The message shapes are from the Codex app-server schema. The identifiers and content are synthetic.
export const CODEX_NATIVE_SUBAGENT_TURN = {
  "source": "Message shapes from `codex app-server generate-json-schema` for codex-cli 0.167.2; identifiers and text are fixture values.",
  "threadId": "thread-native",
  "turnId": "turn-native",
  "beforeApproval": [
    {"method":"turn/started","params":{"threadId":"thread-native","turn":{"id":"turn-native","items":[],"status":"inProgress"}}},
    {"method":"item/started","params":{"threadId":"thread-native","turnId":"turn-native","startedAtMs":1789000000000,"item":{"type":"collabAgentToolCall","id":"collab-spawn-1","tool":"spawnAgent","status":"inProgress","senderThreadId":"thread-native","receiverThreadIds":[],"agentsStates":{},"prompt":"Write parser tests.","model":"gpt-5.6-sol","reasoningEffort":"low"}}},
    {"method":"thread/started","params":{"thread":{"id":"thread-child","cliVersion":"0.167.2","parentThreadId":"thread-native","source":{"subAgent":{"thread_spawn":{"parent_thread_id":"thread-native","depth":1,"agent_nickname":"Ada","agent_role":"worker"}}},"agentNickname":"Ada","agentRole":"worker"}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000100,"item":{"type":"collabAgentToolCall","id":"collab-spawn-1","tool":"spawnAgent","status":"completed","senderThreadId":"thread-native","receiverThreadIds":["thread-child"],"agentsStates":{"thread-child":{"status":"pendingInit","message":null}},"prompt":"Write parser tests.","model":"gpt-5.6-sol","reasoningEffort":"low"}}},
    {"method":"item/started","params":{"threadId":"thread-child","turnId":"turn-child","startedAtMs":1789000000150,"item":{"type":"commandExecution","id":"child-command","command":"pnpm test","cwd":"/workspace","status":"inProgress","commandActions":[]}}},
    {"method":"thread/tokenUsage/updated","params":{"threadId":"thread-child","turnId":"turn-child","tokenUsage":{"total":{"totalTokens":9,"inputTokens":5,"cachedInputTokens":0,"outputTokens":4,"reasoningOutputTokens":0},"last":{"totalTokens":9,"inputTokens":5,"cachedInputTokens":0,"outputTokens":4,"reasoningOutputTokens":0}}}},
    {"method":"thread/settings/updated","params":{"threadId":"thread-child","threadSettings":{"approvalPolicy":"on-request","multiAgentMode":"enabled"}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000200,"item":{"type":"subAgentActivity","id":"activity-1","kind":"started","agentThreadId":"thread-child","agentPath":"worker","model":"gpt-5.6-sol","reasoningEffort":"low"}}},
    {"method":"hook/started","params":{"threadId":"thread-native","turnId":"turn-native","run":{"id":"hook-run-1","eventName":"userPromptSubmit","displayOrder":0,"entries":[],"executionMode":"sync","handlerType":"prompt","scope":"turn","sourcePath":"/workspace/.codex/hooks.json","startedAt":1789000000250,"status":"running"}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000300,"item":{"type":"hookPrompt","id":"hook-prompt-1","fragments":[{"hookRunId":"hook-run-1","text":"Keep tests deterministic."}]}}},
    {"method":"item/started","params":{"threadId":"thread-native","turnId":"turn-native","startedAtMs":1789000000350,"item":{"type":"mcpToolCall","id":"mcp-1","server":"docs","tool":"search","status":"inProgress","arguments":{"query":"parser"}}}},
    {"method":"item/mcpToolCall/progress","params":{"threadId":"thread-native","turnId":"turn-native","itemId":"mcp-1","message":"Searching docs"}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000400,"item":{"type":"mcpToolCall","id":"mcp-1","server":"docs","tool":"search","status":"completed","arguments":{"query":"parser"},"result":{"content":[{"type":"text","text":"Parser guide"}]},"durationMs":50}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000450,"item":{"type":"dynamicToolCall","id":"dynamic-1","namespace":"browser","tool":"open","status":"completed","arguments":{},"success":true,"durationMs":5}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000500,"item":{"type":"sleep","id":"sleep-1","durationMs":1000}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000550,"item":{"type":"functionCallOutput","id":"function-output-1","name":"exec","output":"ok"}}},
    {"method":"skills/changed","params":{}},
    {"method":"thread/goal/updated","params":{"threadId":"thread-native","goal":{"text":"Ship the parser"}}},
    {"method":"item/started","params":{"threadId":"thread-native","turnId":"turn-native","startedAtMs":1789000000600,"item":{"type":"imageGeneration","id":"image-1","status":"generating","revisedPrompt":null}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000650,"item":{"type":"imageGeneration","id":"image-1","status":"completed","revisedPrompt":"A parser diagram","savedPath":"{{imagePath}}","generationId":"gen-1","failure":null}}},
  ],
  "approval": {
    "id": "approval-1",
    "method": "item/commandExecution/requestApproval",
    "params": {
      "threadId": "thread-native",
      "turnId": "turn-native",
      "itemId": "command-1",
      "startedAtMs": 1789000000700,
      "reason": "Run the parser tests?",
      "command": "pnpm test",
      "cwd": "/workspace",
      "availableDecisions": [
        "accept",
        "acceptForSession",
        {"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pnpm","test"]}},
        "decline",
        "cancel",
      ],
    },
  },
  "afterApproval": [
    {"method":"serverRequest/resolved","params":{"threadId":"thread-native","requestId":"approval-1"}},
    {"method":"item/started","params":{"threadId":"thread-native","turnId":"turn-native","startedAtMs":1789000000800,"item":{"type":"commandExecution","id":"command-1","command":"pnpm test","cwd":"/workspace","status":"inProgress","commandActions":[]}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000000900,"item":{"type":"commandExecution","id":"command-1","command":"pnpm test","cwd":"/workspace","status":"completed","exitCode":0,"durationMs":100,"commandActions":[]}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000001000,"item":{"type":"collabAgentToolCall","id":"collab-wait-1","tool":"wait","status":"completed","senderThreadId":"thread-native","receiverThreadIds":["thread-child"],"agentsStates":{"thread-child":{"status":"completed","message":"Added 12 parser tests."}}}}},
    {"method":"item/completed","params":{"threadId":"thread-native","turnId":"turn-native","completedAtMs":1789000001100,"item":{"type":"futureItem","id":"future-1","status":"completed"}}},
    {"method":"thread/tokenUsage/updated","params":{"threadId":"thread-native","turnId":"turn-native","tokenUsage":{"total":{"totalTokens":42,"inputTokens":30,"cachedInputTokens":0,"outputTokens":12,"reasoningOutputTokens":0},"last":{"totalTokens":42,"inputTokens":30,"cachedInputTokens":0,"outputTokens":12,"reasoningOutputTokens":0}}}},
    {"method":"turn/completed","params":{"threadId":"thread-native","turn":{"id":"turn-native","items":[],"status":"completed"}}},
  ],
} as const;
