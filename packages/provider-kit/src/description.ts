// ------------------------------------------------------------------------------------------------
//                description.ts - Native harness installation and capability description
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationFlow, AgentCapabilities, AgentProviderKey } from '@agen-ai/agent-protocol';

export interface ProviderDescription {
  readonly providerKey: AgentProviderKey;
  readonly displayName: string;
  readonly harness: Readonly<{ kind: 'cli' | 'sdk'; command?: string; sdkPackage?: string; installation: string }>;
  readonly platforms: readonly ('darwin' | 'linux')[];
  readonly authentication: Readonly<{
    apiKey: readonly string[];
    harnessLogin: readonly Readonly<{ flow: AgentAuthenticationFlow; label: string }>[];
    external?: readonly string[];
  }>;
  readonly recordedRelease: string;
  readonly capabilities: AgentCapabilities;
}
