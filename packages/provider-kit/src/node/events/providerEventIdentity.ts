// ------------------------------------------------------------------------------------------------
//                providerEventIdentity.ts - Stable neutral provider event correlation
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import {
  parseAgentProviderRefs,
  type AgentProviderRefs,
} from '@agen-ai/agent-protocol';

// ------------------------------------------------------------------------------------------------
//                Stable Local Identity
// ------------------------------------------------------------------------------------------------

export function createProviderLocalEventId(
  prefix: string,
  kind: string,
  providerIdentity: string,
): string {
  const digest = createHash('sha256')
    .update(`${kind}\u0000${providerIdentity}`)
    .digest('hex')
    .slice(0, 24);
  return `${prefix}-${kind}-${digest}`;
}

// ------------------------------------------------------------------------------------------------
//                Provider References
// ------------------------------------------------------------------------------------------------

export function createProviderRefs(
  input: Readonly<{
    conversationId?: string;
    turnId?: string;
    itemId?: string;
    requestId?: string;
    historyAnchor?: string;
  }>,
): AgentProviderRefs | undefined {
  const present = Object.fromEntries(
    Object.entries(input).filter(([, value]) => value !== undefined),
  );
  if (Object.keys(present).length === 0) return undefined;
  return Object.freeze(parseAgentProviderRefs(present));
}
