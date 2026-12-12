// ------------------------------------------------------------------------------------------------
//                mapperEvent.ts - Canonical Grok Build event and safe source construction
// ------------------------------------------------------------------------------------------------

import type { AgentProviderRefs } from '@agen-ai/agent-protocol';

import {
  createProviderRuntimeEvent,
  type ProviderMappedProviderObservation,
  type ProviderRuntimeEventInput,
} from '@agen-ai/provider-kit';
import {
  createProviderLocalEventId,
  createProviderRefs,
} from '@agen-ai/provider-kit/node';
import { grokBuildReferenceId } from './credentials.js';
import type { GrokBuildTurnMappingContext } from './mapperTypes.js';

// ------------------------------------------------------------------------------------------------
//                Stable Identity
// ------------------------------------------------------------------------------------------------

export function grokBuildLocalId(kind: string, providerIdentity: string,): string {
  return createProviderLocalEventId('grok', kind, providerIdentity);
}

export function grokBuildProviderRefs(
  context: GrokBuildTurnMappingContext,
  itemId?: string,
  requestId?: string,
): AgentProviderRefs {
  const refs = createProviderRefs({
    conversationId: grokBuildReferenceId('session', context.providerThreadId),
    turnId: grokBuildReferenceId('prompt', context.providerTurnId),
    ...(itemId ? { itemId: grokBuildReferenceId('tool', itemId) } : {}),
    ...(requestId ? { requestId: grokBuildReferenceId('request', requestId) } : {}),
  });
  if (!refs) throw new TypeError('Grok Build provider references are empty.');
  return refs;
}

// ------------------------------------------------------------------------------------------------
//                Canonical Builder
// ------------------------------------------------------------------------------------------------

type GrokBuildEventInput = ProviderRuntimeEventInput;

export function createGrokBuildRuntimeEvent(
  context: GrokBuildTurnMappingContext,
  occurredAt: string,
  source: Readonly<{ method: string; payload: Record<string, unknown> }> | null,
  input: GrokBuildEventInput,
  providerRequestContext?: unknown,
): ProviderMappedProviderObservation {
  return createProviderRuntimeEvent({
    context,
    occurredAt,
    event: input,
    ...(source ? { source } : {}),
    providerRequestContext,
  });
}
