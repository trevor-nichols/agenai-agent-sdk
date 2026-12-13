// ------------------------------------------------------------------------------------------------
//                providerSource.ts - Provider environment source leases
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceId } from '@agen-ai/agent-protocol';

import type {
  ProviderEnvironmentSourceLease,
  ProviderEnvironmentSourceOwner,
  ProviderEnvironmentSources,
} from './sources.js';

/**
 * Instance-owned lifetime for a provider's native environment source.
 *
 * The authority reader returns only a trusted opaque source fingerprint. It
 * is kept private here and is never an account identity or visibility grant.
 */
export interface ProviderEnvironmentSource {
  readonly current: () => ProviderEnvironmentSourceLease | null;
  readonly refresh: () => ProviderEnvironmentSourceLease;
  readonly invalidate: () => void;
  readonly dispose: () => void;
}

export interface CreateProviderEnvironmentSourceInput {
  readonly environmentSources: ProviderEnvironmentSources;
  readonly instanceId: AgentInstanceId;
  readonly readAuthority: () => string | null;
}

const SOURCE_DISPOSED = 'environment_source_disposed';
const SOURCE_SUPERSEDED = 'environment_source_refresh_superseded';
const SOURCE_AUTHORITY_UNAVAILABLE =
  'environment_source_authority_unavailable';
const SOURCE_AUTHORITY_INVALID = 'environment_source_authority_invalid';

function readOpaqueAuthority(
  readAuthority: () => string | null,
): string | null {
  let authority: string | null;
  try {
    authority = readAuthority();
  } catch {
    throw new Error(SOURCE_AUTHORITY_UNAVAILABLE);
  }
  if (authority !== null && typeof authority !== 'string') {
    throw new TypeError(SOURCE_AUTHORITY_INVALID);
  }
  return authority;
}

export function createProviderEnvironmentSource(
  input: CreateProviderEnvironmentSourceInput,
): ProviderEnvironmentSource {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Provider environment source input is required.');
  }
  if (typeof input.readAuthority !== 'function') {
    throw new TypeError('Provider environment source authority reader is required.');
  }

  let disposed = false;
  let authority = readOpaqueAuthority(input.readAuthority);
  let lease: ProviderEnvironmentSourceLease | null = null;
  // This fences callbacks which run synchronously while the ledger replaces a
  // source. It is an operation marker, not a second source-generation ID.
  let operation = 0;
  const ownerController = new AbortController();

  function retireCurrent(): void {
    const previous = lease;
    lease = null;
    previous?.retire();
  }

  function invalidate(): void {
    operation += 1;
    retireCurrent();
  }

  const owner: ProviderEnvironmentSourceOwner = {
    signal: ownerController.signal,
    isCurrent: (): boolean => {
      if (disposed) return false;
      try {
        const observed = readOpaqueAuthority(input.readAuthority);
        if (observed !== authority) {
          invalidate();
          return false;
        }
        return true;
      } catch {
        invalidate();
        return false;
      }
    },
  };

  function current(): ProviderEnvironmentSourceLease | null {
    if (disposed || !lease) return null;
    const candidate = lease;
    if (candidate.isCurrent()) return candidate;
    if (lease === candidate) retireCurrent();
    return lease?.isCurrent() === true ? lease : null;
  }

  function currentAfterSupersession(): ProviderEnvironmentSourceLease {
    if (disposed) throw new Error(SOURCE_DISPOSED);
    const replacement = current();
    if (replacement) return replacement;
    throw new Error(SOURCE_SUPERSEDED);
  }

  function refresh(): ProviderEnvironmentSourceLease {
    if (disposed) throw new Error(SOURCE_DISPOSED);
    const operationAtStart = ++operation;
    let nextAuthority: string | null;
    try {
      nextAuthority = readOpaqueAuthority(input.readAuthority);
    } catch (error) {
      invalidate();
      throw error;
    }

    const previous = lease;
    if (previous && nextAuthority === authority && previous.isCurrent()) {
      return previous;
    }
    if (operation !== operationAtStart) {
      return currentAfterSupersession();
    }

    retireCurrent();
    if (disposed) throw new Error(SOURCE_DISPOSED);
    if (operation !== operationAtStart) {
      return currentAfterSupersession();
    }
    authority = nextAuthority;

    const replacement = input.environmentSources.register(input.instanceId, owner);
    if (disposed || operation !== operationAtStart) {
      replacement.retire();
      return currentAfterSupersession();
    }
    lease = replacement;
    return replacement;
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    operation += 1;
    retireCurrent();
    ownerController.abort();
  }

  try {
    lease = input.environmentSources.register(input.instanceId, owner);
  } catch (error) {
    ownerController.abort();
    throw error;
  }

  return Object.freeze({ current, refresh, invalidate, dispose });
}
