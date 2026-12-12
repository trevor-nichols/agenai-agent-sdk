// ------------------------------------------------------------------------------------------------
//                fingerprints.ts - Bounded environment observation fingerprints - Dependencies: Node crypto
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { serializeBoundedCanonicalJson } from '../json/boundedCanonicalJson.js';

import type {
  AgentEnvironmentDomain,
  AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';

// The public environment snapshot is capped at 2 MiB. Keep the fingerprint
// input bound aligned with that contract so a digest cannot become an
// unbounded retention surface before snapshot validation runs.
export const AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_DEPTH = 32 as const;
export const AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_BYTES = 2 * 1_024 * 1_024;

/** Return the SHA-256 digest of a complete observation, including timestamps. */
export function environmentObservationDigest(value: unknown): string {
  return createHash('sha256')
    .update(serializeBoundedCanonicalJson(value, {
      maximumBytes: AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_BYTES,
      maximumDepth: AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_DEPTH,
    }), 'utf8')
    .digest('hex');
}

function omitTopLevelCatalogObservationTime(
  result: AgentEnvironmentSnapshot[AgentEnvironmentDomain],
): unknown {
  if (result.kind !== 'available') return result;

  const catalog = result.catalog;
  if (
    catalog === null
    || typeof catalog !== 'object'
    || Array.isArray(catalog)
  ) {
    return result;
  }

  const { observedAt: _observedAt, ...semanticCatalog } = catalog;
  return { ...result, catalog: semanticCatalog };
}

/**
 * Return the digest used for semantic environment revisions.
 *
 * Only the selected domain result's catalog observation time is omitted;
 * nested `observedAt` fields and every other field remain part of the digest.
 */
export function environmentDomainSemanticDigest(
  result: AgentEnvironmentSnapshot[AgentEnvironmentDomain],
): string {
  return environmentObservationDigest(omitTopLevelCatalogObservationTime(result));
}
