// ------------------------------------------------------------------------------------------------
//                providerBinding.ts - Provider-native binding normalization
// ------------------------------------------------------------------------------------------------

import {
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  type AgentSessionBinding,
} from '@agen-ai/agent-protocol';

// ------------------------------------------------------------------------------------------------
//                Construction
// ------------------------------------------------------------------------------------------------

export function createProviderSessionBinding(input: {
  readonly conversationId: string;
  readonly historyAnchor?: string;
}): AgentSessionBinding {
  return Object.freeze({
    conversationId: parseAgentProviderConversationId(input.conversationId),
    ...(input.historyAnchor === undefined
      ? {}
      : {
          historyAnchor: parseAgentProviderHistoryAnchor(input.historyAnchor),
        }),
  });
}
