// ------------------------------------------------------------------------------------------------
//                providerIdentity.ts - neutral provider identity
// ------------------------------------------------------------------------------------------------

import type {
  AgentInstanceId,
  AgentProviderKey,
} from '@agen-ai/agent-protocol';

export interface ProviderIdentity {
  readonly providerKey: AgentProviderKey;
  readonly instanceId: AgentInstanceId;
}

export interface ProviderCatalogReadiness {
  readonly state: 'ready' | 'not_ready';
  readonly reasonCode: string | null;
  readonly version: string | null;
  readonly checkedAt: string;
}
