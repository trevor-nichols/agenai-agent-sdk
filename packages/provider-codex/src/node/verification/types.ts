// ------------------------------------------------------------------------------------------------
//                types.ts - Public inputs and results for verified Codex discovery
// ------------------------------------------------------------------------------------------------

import type { AgentConfigurationCatalog, AgentInstanceId, AgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderDriver } from '@agen-ai/agent-runtime';

import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexProviderOptions } from '../options.js';

declare const binding: unique symbol;
/** A process-local capability. Copying or serializing it loses authority. */
export type CodexAccountBinding = Readonly<{ [binding]: true }>;

export interface CodexDiscoveryInput {
  readonly instanceId: AgentInstanceId;
  /** Absolute, canonical directory of the intended session. */
  readonly workingDirectory: string;
  readonly signal?: AbortSignal;
}

export interface CodexApprovalScope extends Omit<CodexDiscoveryInput, 'signal'> {
  readonly sessionId: AgentSessionId;
}

export interface CodexApproval {
  readonly binding: CodexAccountBinding;
  readonly model: string;
  readonly reasoningEffort: string;
  /** Absolute Unix time in milliseconds. */
  readonly expiresAtMs: number;
}

export type CodexDiscoveryReason = 'instance_unavailable' | 'authority_unavailable' | 'identity_unavailable'
  | 'route_unverified' | 'account_changed' | 'catalog_incomplete' | 'timed_out' | 'canceled';

export type CodexDiscovery =
  | Readonly<{ kind: 'verified'; route: CodexAuthMode; catalog: AgentConfigurationCatalog; binding: CodexAccountBinding }>
  | Readonly<{ kind: 'unavailable'; reason: CodexDiscoveryReason }>;

export interface VerifiedCodexProviderOptions extends CodexProviderOptions {
  /** A non-secret, never-reused revision covering the trusted launch inputs and key version. */
  readonly readAuthority: (instanceId: AgentInstanceId) => string | null;
  /** An explicit approval stored under this exact instance, session and working directory. */
  readonly readApproval: (scope: CodexApprovalScope) => CodexApproval | null;
}

export interface VerifiedCodexProvider {
  readonly driver: AgentProviderDriver;
  readonly discover: (input: CodexDiscoveryInput) => Promise<CodexDiscovery>;
}
