// ------------------------------------------------------------------------------------------------
//                index.ts - Standalone agent host public entry - Dependencies: host modules
// ------------------------------------------------------------------------------------------------

export {
  AGENT_HOST_ERROR_CODES, AgentHostCleanupError, AgentHostError, AgentSessionStoreConflictError, type AgentHostErrorCode, type AgentHostStoreDiagnostics,
} from "./errors.js";
export type { AgentProviderAuthenticationMethod } from "@agen-ai/agent-runtime";
export { createAgentHost } from "./host.js";
export { createInMemoryAgentSessionStore } from "./store.js";
export type {
  AgentHost,
  AgentHostWithAuthenticationMethods,
  AgentHostAuthenticationPhase,
  AgentHostAuthenticationState,
  AgentHostBranchInput,
  AgentHostLimits,
  AgentHostOpenSessionInput,
  AgentHostSession,
  AgentHostSessionRecord,
  AgentHostSteeringResult,
  AgentHostTurnHandlers,
  AgentHostTurnInput,
  AgentHostTurnResult,
  AgentSessionStore,
  CreateAgentHostInput,
} from "./types.js";
