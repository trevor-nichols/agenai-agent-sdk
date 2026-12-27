// ------------------------------------------------------------------------------------------------
//                codex-session.mjs - Packed Codex provider example through the agent host - Dependencies: none
// ------------------------------------------------------------------------------------------------

export const PROVIDER_CODEX_PACKAGES = Object.freeze([
  "@agen-ai/validation",
  "@agen-ai/agent-protocol",
  "@agen-ai/agent-runtime",
  "@agen-ai/provider-kit",
  "@agen-ai/agent-host",
  "@agen-ai/provider-codex",
]);

/** The scripted `codex` is a real child process, so the example needs Node's child-process permission. */
export const PROVIDER_CODEX_EXAMPLE = Object.freeze({
  name: "provider-codex",
  directory: "scripts/architecture/agent-sdk-consumers/provider-codex/example",
  entry: "consumer.ts",
  allowChildProcess: true,
});

const exact = (value) => ({ kind: "exact", value });

/** Hand-written from the recordings: the codex-cli 0.167.2 subagent turn, then the file-change turn. */
export const EXPECTED_PROVIDER_CODEX_REPORT = Object.freeze({
  example: "provider-codex",
  verified: { admission: "checked_before_send", source: "settings_update", model: "gpt-5.6-luna", reasoningEffort: "low", modelProvider: "openai" },
  outcomes: ["completed", "completed"],
  terminalSources: ["turn/completed", "turn/completed"],
  commandExecution: "completed",
  mcpToolCall: "completed",
  approvals: [
    { options: ["accept", "acceptForSession", "acceptWithExecpolicyAmendment", "decline", "cancel"], answered: "accept" },
    { options: ["accept", "acceptForSession", "cancel"], answered: "accept" },
  ],
  collaboration: { nodes: 1 },
  usage: { inputTokens: exact(51243), outputTokens: exact(156), descendants: "included" },
  fileChange: ["hello.txt"],
});
