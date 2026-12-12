// ------------------------------------------------------------------------------------------------
//                policy.ts - Display policy for raw harness text; from providerAdapters/grokBuild/publication.ts
// ------------------------------------------------------------------------------------------------

import type { AgentProviderKey } from '@agen-ai/agent-protocol';

export interface ProviderDisplayContext {
  readonly field: string;
  readonly kind: 'display' | 'identity';
  readonly providerKey: AgentProviderKey;
}

export type ProviderDisplayPolicy = (value: string, context: ProviderDisplayContext) => string | undefined;
