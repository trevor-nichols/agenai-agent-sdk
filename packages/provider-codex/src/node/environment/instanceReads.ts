// ------------------------------------------------------------------------------------------------
//                instanceReads.ts - Codex instance environment read limits, source leases and revisions - Dependencies: client
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import type {
  AgentEnvironmentId,
  AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';
import { AGENT_ENVIRONMENT_DOMAINS } from '@agen-ai/agent-protocol';

import { serializeBoundedCanonicalJson } from '@agen-ai/provider-kit/node';
import type { ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import type { CodexAppServerClient } from '../client.js';
import type { ProviderEnvironmentSource } from '@agen-ai/provider-kit/node';

export const INSTANCE_ENVIRONMENT_DOMAINS = Object.freeze(
  AGENT_ENVIRONMENT_DOMAINS.filter((domain) => domain !== 'commands'),
);
const MAX_FINGERPRINT_BYTES = 2 * 1_024 * 1_024;
const MAX_FINGERPRINT_DEPTH = 32;

const SOURCE_UNAVAILABLE = 'codex_environment_source_unavailable';
export const SOURCE_CHANGED = 'codex_environment_source_changed';
export const INSTANCE_DISPOSED = 'codex_instance_environment_disposed';
export const READ_IN_PROGRESS = 'codex_environment_read_in_progress';
const REVISION_EXHAUSTED = 'codex_environment_revision_exhausted';

export interface OpenedCodexEnvironmentClient {
  readonly client: CodexAppServerClient;
  readonly workingDirectory: string;
  readonly close: () => Promise<void>;
}

export interface CachedEnvironmentSnapshot {
  readonly environmentId: AgentEnvironmentId;
  readonly sourceGeneration: string;
  readonly revision: number;
  readonly semanticFingerprint: string;
}

export type ClientCleanupAttempt =
  | Readonly<{ failed: false }>
  | Readonly<{ failed: true; error: unknown }>;

export function assertSourceLease(
  source: ProviderEnvironmentSource,
): ProviderEnvironmentSourceLease {
  let lease: ProviderEnvironmentSourceLease | null;
  try {
    lease = source.current();
  } catch {
    throw new Error(SOURCE_UNAVAILABLE);
  }
  if (!lease || lease.signal.aborted) throw new Error(SOURCE_UNAVAILABLE);
  try {
    if (!lease.isCurrent()) throw new Error(SOURCE_UNAVAILABLE);
  } catch {
    throw new Error(SOURCE_UNAVAILABLE);
  }
  return lease;
}

function withoutVolatileSnapshotFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutVolatileSnapshotFields);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Readonly<Record<string, unknown>>)
      .filter(([key]) => key !== 'revision' && key !== 'observedAt')
      .map(([key, entry]) => [key, withoutVolatileSnapshotFields(entry)]),
  );
}

export function snapshotSemanticFingerprint(snapshot: AgentEnvironmentSnapshot): string {
  const serialized = serializeBoundedCanonicalJson(
    withoutVolatileSnapshotFields(snapshot),
    {
      maximumBytes: MAX_FINGERPRINT_BYTES,
      maximumDepth: MAX_FINGERPRINT_DEPTH,
    },
  );
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function nextRevision(
  previous: CachedEnvironmentSnapshot | null,
  semanticFingerprint: string,
): number {
  if (!previous || previous.semanticFingerprint !== semanticFingerprint) {
    const revision = previous ? previous.revision + 1 : 1;
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error(REVISION_EXHAUSTED);
    }
    return revision;
  }
  return previous.revision;
}
