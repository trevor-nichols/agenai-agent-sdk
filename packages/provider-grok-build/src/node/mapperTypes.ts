// ------------------------------------------------------------------------------------------------
//                mapperTypes.ts - Grok Build neutral event correlation and mapping state
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue } from "@agen-ai/acp-transport";
import type {
  AgentItemSnapshot,
  AgentRequestId,
  AgentRequestResolution,
  AgentSessionId,
  AgentTurnId,
} from '@agen-ai/agent-protocol';
import type { ProviderMappedProviderObservation } from "@agen-ai/provider-kit";

import type { GrokBuildSessionState } from './acpBoundary.js';
import type { GrokBuildCollaborationGraph } from './collaboration.js';
import type { GrokBuildEffectiveSettings } from './effectiveSettings.js';
import type { GrokBuildNativeRequest, GrokBuildNativeRequestKind } from './nativeRequests.js';
import type { GrokBuildTokenUsage } from "./usage.js";

// ------------------------------------------------------------------------------------------------
//                Context And State
// ------------------------------------------------------------------------------------------------

export interface GrokBuildTurnMappingContext {
  readonly sessionId: AgentSessionId;
  readonly turnId: AgentTurnId;
  readonly providerThreadId: string;
  /** The Grok process serving the turn; a restarted Grok reuses its JSON-RPC request ids. */
  readonly materializationRevision: number;
  /** The `_meta.promptId` the provider sends with its prompt; Grok echoes it on that prompt's updates. */
  readonly providerTurnId: string;
  readonly manualCompactionRequested: boolean;
  /** Paths inside it are shown relative to it; other paths are left out of item details. */
  readonly workspaceRoot?: string;
  readonly expiresAt?: string;
}

export interface GrokBuildContextUsageState {
  lastUsedTokens: number | null;
  allowNextUsageDecrease: boolean;
}

export interface GrokBuildContentState {
  readonly providerMessageId: string;
  /** From the message id's credential alias when the message started, so a later registration keeps the item. */
  readonly itemId: string;
  readonly kind: "text" | "reasoning";
  started: boolean;
  completed: boolean;
  retainedCredentialPrefix: string;
}

export type GrokBuildToolStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "canceled";

/** Grok's own tool identity from `_meta["x.ai/tool"]`, refined as later updates arrive. */
export interface GrokBuildNativeTool {
  readonly nativeName: string;
  readonly displayName: string;
  readonly kind?: string;
  readonly unknownKind?: boolean;
  /** The MCP server a tool outside Grok's own `grok_build` namespace belongs to, as members see it. */
  readonly serverName?: string;
  readonly label?: string;
}

/** An item snapshot without its status, one variant per item kind. */
type ToolItemKind = 'dynamic_tool_call' | 'mcp_tool_call' | 'command_execution' | 'file_change' | 'web_search' | 'collaboration_tool_call';
export type GrokBuildToolSnapshot = Extract<AgentItemSnapshot, { itemKind: ToolItemKind }> extends infer Snapshot
  ? Snapshot extends AgentItemSnapshot ? Omit<Snapshot, 'status'> : never
  : never;

export interface GrokBuildToolState {
  readonly providerThreadId: string;
  readonly toolCallId: string;
  native: GrokBuildNativeTool;
  observedSnapshot: GrokBuildToolSnapshot;
  snapshot: GrokBuildToolSnapshot;
  status: GrokBuildToolStatus;
  output?: string;
}

/** One open native request: an answer for each canonical option, or a builder for elicitation answers. */
export interface GrokBuildPendingRequest {
  readonly kind: GrokBuildNativeRequestKind;
  readonly providerRequestKey: string;
  readonly canonicalRequestId: AgentRequestId;
  readonly native: GrokBuildNativeRequest;
  readonly subjectItemId?: string;
  readonly syntheticToolKey?: string;
  readonly answer: (resolution: AgentRequestResolution) => AcpJsonValue | null;
  status: "pending" | "resolved" | "canceled" | "withdrawn";
  resolutionEmitted: boolean;
}

/** Session-scoped observations that outlive one materialization and one turn. */
export interface GrokBuildSessionObservations {
  readonly collaboration: GrokBuildCollaborationGraph;
  /** Grok's own models (for context windows); the current model comes from the live session. */
  readonly settings: () => Pick<GrokBuildEffectiveSettings, 'models'> | undefined;
  readonly sessionState: () => GrokBuildSessionState;
}

export interface GrokBuildTurnMappingState {
  readonly contents: Map<string, GrokBuildContentState>;
  readonly tools: Map<string, GrokBuildToolState>;
  toolOutputUnits: number;
  /** By canonical request id; a settled request's native params are already released. */
  readonly requests: Map<string, GrokBuildPendingRequest>;
  readonly contextUsage: GrokBuildContextUsageState;
  readonly observations?: GrokBuildSessionObservations;
  /** Present only for a live materialization, which owns consumption accounting. */
  readonly tokenUsage?: GrokBuildTokenUsage;
  compactionOrdinal: number;
  latestResponseUsedTokens: number | null;
  usageObservation: Readonly<{
    promptId: string;
    signature: string;
  }> | null;
  /** A turn closes its usage series with at most one checkpoint. */
  usageCheckpointed: boolean;
  planSignature: string | null;
  terminalExtension: Readonly<{
    promptId: string;
    stopReason: string;
  }> | null;
  providerPromptId: string | null;
  terminal: "completed" | "failed" | "canceled" | null;
}

export interface GrokBuildMappedUpdate {
  readonly events: readonly ProviderMappedProviderObservation[];
}

export class GrokBuildTurnMappingError extends Error {
  constructor(readonly reasonCode: string) {
    super("Grok Build emitted an incompatible turn update.");
    this.name = "GrokBuildTurnMappingError";
  }
}

export function createGrokBuildContextUsageState(): GrokBuildContextUsageState {
  return {
    lastUsedTokens: null,
    allowNextUsageDecrease: false,
  };
}

export function createGrokBuildTurnMappingState(
  contextUsage = createGrokBuildContextUsageState(),
  tokenUsage?: GrokBuildTokenUsage,
  observations?: GrokBuildSessionObservations,
): GrokBuildTurnMappingState {
  return {
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(observations ? { observations } : {}),
    contents: new Map(),
    tools: new Map(),
    toolOutputUnits: 0,
    requests: new Map(),
    contextUsage,
    compactionOrdinal: 0,
    latestResponseUsedTokens: null,
    usageObservation: null,
    usageCheckpointed: false,
    planSignature: null,
    terminalExtension: null,
    providerPromptId: null,
    terminal: null,
  };
}
