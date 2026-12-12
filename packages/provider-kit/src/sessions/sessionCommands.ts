// ------------------------------------------------------------------------------------------------
//                sessionCommands.ts - Concrete adapter session operation contexts
// ------------------------------------------------------------------------------------------------

import type {
  AgentProviderSessionContext,
  AgentProviderInterruptTurnInput,
  AgentProviderResolveRequestInput,
  AgentProviderStartTurnInput,
  AgentProviderSteerTurnInput,
} from '@agen-ai/agent-runtime';

// ------------------------------------------------------------------------------------------------
//                Session-Owned Provider Operation Contexts
// ------------------------------------------------------------------------------------------------

export type ProviderRunTurnContext =
  AgentProviderSessionContext &
    AgentProviderStartTurnInput &
    Readonly<{ providerConversationId: string }>;

export type ProviderResolveRequestContext =
  AgentProviderSessionContext &
    AgentProviderResolveRequestInput &
    Readonly<{ providerConversationId: string }>;

export type ProviderInterruptTurnContext =
  AgentProviderSessionContext &
    AgentProviderInterruptTurnInput &
    Readonly<{ providerConversationId: string }>;

export type ProviderSteerTurnContext =
  AgentProviderSessionContext &
    AgentProviderSteerTurnInput &
    Readonly<{ providerConversationId: string }>;
