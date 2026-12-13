// ------------------------------------------------------------------------------------------------
//                proof.mjs - Offline Grok Build provider and host proof from installed tarballs
// ------------------------------------------------------------------------------------------------

import { runAgentHostConsumer } from "../agent-host/proof.mjs";

const packages = [
  "@agen-ai/validation", "@agen-ai/agent-protocol", "@agen-ai/agent-runtime", "@agen-ai/acp-transport",
  "@agen-ai/provider-kit", "@agen-ai/agent-host", "@agen-ai/provider-grok-build",
];

export function runGrokBuildConsumer(context) {
  return runAgentHostConsumer({
    ...context,
    packages,
    example: {
      name: "provider-grok-build",
      directory: "scripts/architecture/agent-sdk-consumers/provider-grok-build",
      entry: "consumer.ts",
    },
    allowChildProcess: true,
    expectedLines: [
      "provider-grok-build: command_execution completed",
      "provider-grok-build: approval options=always-allow,allow-once,reject-once,reject-always answered=allow-once",
      "provider-grok-build: elicitation answered",
      "provider-grok-build: usage observed descendants=included",
      "provider-grok-build: ok",
      "provider-grok-build: collaboration.updated nodes=1",
      "provider-grok-build: host completed a turn longer than the approval deadline",
    ],
  });
}
