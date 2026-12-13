// ------------------------------------------------------------------------------------------------
//                mapperEvent.ts - Canonical Grok Build event and safe source construction
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  safeParseAgentProviderConversationId,
  safeParseAgentProviderItemRef,
  safeParseAgentProviderRequestRef,
  safeParseAgentProviderTurnRef,
  type AgentProviderRefs,
} from '@agen-ai/agent-protocol';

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

/**
 * UTF-8 hashing turns every lone surrogate into U+FFFD, so an identity that is not well-formed UTF-16 is hashed by
 * its JSON text instead. Its input starts with NUL, which no well-formed `kind\0identity` input does.
 */
export function grokBuildLocalId(kind: string, providerIdentity: string,): string {
  if (providerIdentity.isWellFormed()) return createProviderLocalEventId('grok', kind, providerIdentity);
  const digest = createHash('sha256').update(`\0utf16\0${kind}\0${JSON.stringify(providerIdentity)}`).digest('hex');
  return `grok-${kind}-${digest.slice(0, 24)}`;
}

const PROVIDER_REFERENCES = {
  session: safeParseAgentProviderConversationId,
  prompt: safeParseAgentProviderTurnRef,
  tool: safeParseAgentProviderItemRef,
  request: safeParseAgentProviderRequestRef,
} as const;

/**
 * Grok's id as members see it: unchanged when the protocol accepts it, otherwise `grok-<scope>-sha256-<hex>`. The
 * digest covers the id's JSON text, which keeps lone surrogates distinct, and follows the credential alias, so it is
 * never computed over a credential.
 */
export function grokBuildPublishedReference(scope: keyof typeof PROVIDER_REFERENCES, native: string): string {
  const reference = grokBuildReferenceId(scope, native);
  if (PROVIDER_REFERENCES[scope](reference).success) return reference;
  return `grok-${scope}-sha256-${createHash('sha256').update(JSON.stringify(reference)).digest('hex')}`;
}

export function grokBuildProviderRefs(
  context: GrokBuildTurnMappingContext,
  itemId?: string,
  requestId?: string,
): AgentProviderRefs {
  const refs = createProviderRefs({
    conversationId: grokBuildPublishedReference('session', context.providerThreadId),
    turnId: grokBuildPublishedReference('prompt', context.providerTurnId),
    ...(itemId === undefined ? {} : { itemId: grokBuildPublishedReference('tool', itemId) }),
    ...(requestId === undefined ? {} : { requestId: grokBuildPublishedReference('request', requestId) }),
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
