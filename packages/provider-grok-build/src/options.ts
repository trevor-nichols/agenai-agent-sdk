// ------------------------------------------------------------------------------------------------
//                options.ts - Public Grok Build driver and instance configuration
// ------------------------------------------------------------------------------------------------

import type { AgentManagedContentCatalog } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic, ProviderDisplayPolicy, ProviderLimits, ProviderStderrOption } from '@agen-ai/provider-kit';
import type { GrokBuildProcessFactory } from './processContracts.js';

export type GrokBuildCredentials =
  | 'harness-login'
  | Readonly<{ apiKey: string }>
  | Readonly<{ authProviderCommand: string }>;

export interface GrokBuildInstanceConfiguration {
  readonly binaryPath?: string;
  readonly homePath?: string;
  readonly credentials?: GrokBuildCredentials;
  readonly env?: Readonly<Record<string, string>>;
  /** Credential variable names from the native environment, including custom model.env_key values. */
  readonly credentialEnvKeys?: readonly string[];
  readonly catalogWorkingDirectory?: string;
}

export interface GrokBuildProviderLimits extends ProviderLimits {
  readonly maxLiveProcesses?: number;
  readonly loginTimeoutMs?: number;
}

export interface GrokBuildSessionInput {
  readonly sessionId: string;
  readonly workingDirectory: string;
  readonly providerConversationId: string | null;
  readonly signal: AbortSignal;
}

export interface GrokBuildProviderOptions extends GrokBuildInstanceConfiguration {
  readonly displayPolicy?: ProviderDisplayPolicy;
  readonly onDiagnostic?: (diagnostic: ProviderDiagnostic) => void;
  readonly stderr?: ProviderStderrOption;
  readonly limits?: GrokBuildProviderLimits;
  readonly clientInfo?: Readonly<{ name: string; version: string }>;
  readonly managedContent?: AgentManagedContentCatalog;
  readonly additionalPluginDirectories?: (input: GrokBuildSessionInput) => Promise<readonly string[]>;
  readonly environmentAuthority?: () => Promise<string | null>;
  readonly accountQuotaToken?: (signal: AbortSignal) => Promise<string | null>;
  readonly processFactory?: GrokBuildProcessFactory;
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}
