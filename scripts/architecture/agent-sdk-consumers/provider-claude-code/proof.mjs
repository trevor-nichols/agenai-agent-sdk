// ------------------------------------------------------------------------------------------------
//                proof.mjs - Offline Claude Code provider and host proof from installed tarballs
// ------------------------------------------------------------------------------------------------

import { runAgentHostConsumer } from "../agent-host/proof.mjs";

const packages = [
  "@agen-ai/validation", "@agen-ai/agent-protocol", "@agen-ai/agent-runtime",
  "@agen-ai/provider-kit", "@agen-ai/agent-host", "@agen-ai/provider-claude-code",
];

export function runClaudeCodeConsumer(context) {
  return runAgentHostConsumer({
    ...context,
    packages,
    example: {
      name: "provider-claude-code",
      directory: "scripts/architecture/agent-sdk-consumers/provider-claude-code",
      entry: "consumer.ts",
    },
    expectedReport: {
      example: "provider-claude-code",
      items: ["collaboration_tool_call", "command_execution", "file_change"],
      approvalOptions: ["allow-once", "allow-remember", "deny"],
      answered: "allow-remember",
      rememberedRuleSentToClaude: true,
      collaborationUpdated: true,
      usageObserved: true,
    },
  });
}
