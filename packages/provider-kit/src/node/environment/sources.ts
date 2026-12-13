// ------------------------------------------------------------------------------------------------
//                sources.ts - bounded native environment source lifetime ledger
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';

import type { AgentInstanceId } from '@agen-ai/agent-protocol';

// This ledger tracks only the lifetime of a trusted native credential source. It
// deliberately does not identify an account, grant permission, select a
// provider, or read ambient process/session/workspace state.
export const PROVIDER_ENVIRONMENT_SOURCE_MAX_REGISTRATIONS = 128 as const;

export interface ProviderEnvironmentSourceOwner {
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}

export type ProviderEnvironmentSourceState =
  | Readonly<{ kind: 'unsupported' }>
  | Readonly<{
      kind: 'available';
      generation: string;
      signal: AbortSignal;
      isCurrent: () => boolean;
    }>;

export interface ProviderEnvironmentSourceLease {
  readonly generation: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly retire: () => void;
}

export interface ProviderEnvironmentSources {
  readonly current: (
    instanceId: AgentInstanceId,
  ) => ProviderEnvironmentSourceState;
  /** Retires the current source without creating a replacement. */
  readonly invalidate: (instanceId: AgentInstanceId) => void;
  readonly register: (
    instanceId: AgentInstanceId,
    owner: ProviderEnvironmentSourceOwner,
  ) => ProviderEnvironmentSourceLease;
  readonly dispose: () => void;
}

interface SourceEntry {
  readonly instanceId: AgentInstanceId;
  readonly owner: ProviderEnvironmentSourceOwner;
  readonly controller: AbortController;
  readonly generation: string;
  readonly onOwnerAbort: () => void;
  readonly source: ProviderEnvironmentSourceState & { kind: 'available' };
  readonly lease: ProviderEnvironmentSourceLease;
  retired: boolean;
}

const UNSUPPORTED_SOURCE: ProviderEnvironmentSourceState = Object.freeze({
  kind: 'unsupported',
});

function assertInstanceId(instanceId: AgentInstanceId): void {
  if (typeof instanceId !== 'string' || instanceId.length === 0) {
    throw new TypeError(
      'An environment source instance ID must be a non-empty string.',
    );
  }
}

function assertOwner(owner: ProviderEnvironmentSourceOwner): void {
  if (!owner || typeof owner !== 'object') {
    throw new TypeError('An environment source owner is required.');
  }
  if (
    !owner.signal
    || typeof owner.signal.addEventListener !== 'function'
    || typeof owner.signal.removeEventListener !== 'function'
    || typeof owner.signal.aborted !== 'boolean'
  ) {
    throw new TypeError('An environment source owner requires an AbortSignal.');
  }
  if (typeof owner.isCurrent !== 'function') {
    throw new TypeError(
      'An environment source owner requires an isCurrent function.',
    );
  }
}

export function createProviderEnvironmentSources(): ProviderEnvironmentSources {
  const entries = new Map<AgentInstanceId, SourceEntry>();
  let disposed = false;

  const retireEntry = (entry: SourceEntry): void => {
    if (entry.retired) {
      return;
    }
    entry.retired = true;
    entry.owner.signal.removeEventListener('abort', entry.onOwnerAbort);
    if (entries.get(entry.instanceId) === entry) {
      entries.delete(entry.instanceId);
    }
    entry.controller.abort();
  };

  const sourceIsCurrent = (entry: SourceEntry): boolean => {
    if (
      disposed
      || entry.retired
      || entries.get(entry.instanceId) !== entry
      || entry.controller.signal.aborted
      || entry.owner.signal.aborted
    ) {
      if (!entry.retired && (entry.owner.signal.aborted || disposed)) {
        retireEntry(entry);
      }
      return false;
    }

    let ownerIsCurrent = false;
    try {
      ownerIsCurrent = entry.owner.isCurrent() === true;
    } catch {
      // A broken lifetime callback cannot establish a qualified source. Retire
      // it synchronously and fail closed for this read.
      ownerIsCurrent = false;
    }
    if (!ownerIsCurrent) {
      retireEntry(entry);
      return false;
    }
    return !entry.controller.signal.aborted;
  };

  const pruneStaleEntries = (): void => {
    for (const entry of entries.values()) {
      sourceIsCurrent(entry);
    }
  };

  const current = (instanceId: AgentInstanceId): ProviderEnvironmentSourceState => {
    assertInstanceId(instanceId);
    if (disposed) {
      return UNSUPPORTED_SOURCE;
    }
    const entry = entries.get(instanceId);
    if (!entry || !sourceIsCurrent(entry)) {
      return UNSUPPORTED_SOURCE;
    }
    return entry.source;
  };

  const invalidate = (instanceId: AgentInstanceId): void => {
    assertInstanceId(instanceId);
    const entry = entries.get(instanceId);
    if (entry) {
      retireEntry(entry);
    }
  };

  const register = (
    instanceId: AgentInstanceId,
    owner: ProviderEnvironmentSourceOwner,
  ): ProviderEnvironmentSourceLease => {
    assertInstanceId(instanceId);
    assertOwner(owner);
    if (disposed) {
      throw new Error('Cannot register an environment source after disposal.');
    }
    if (owner.signal.aborted || owner.isCurrent() !== true) {
      throw new Error('Cannot register a retired environment source owner.');
    }

    pruneStaleEntries();
    const previous = entries.get(instanceId);
    if (!previous && entries.size >= PROVIDER_ENVIRONMENT_SOURCE_MAX_REGISTRATIONS) {
      throw new Error('Environment source registration capacity is exhausted.');
    }

    const controller = new AbortController();
    const generation = randomUUID();
    const entry = {} as SourceEntry;
    const onOwnerAbort = (): void => {
      retireEntry(entry);
    };
    const isCurrent = (): boolean => sourceIsCurrent(entry);
    const source = Object.freeze({
      kind: 'available' as const,
      generation,
      signal: controller.signal,
      isCurrent,
    });
    const lease = Object.freeze({
      generation,
      signal: controller.signal,
      isCurrent,
      retire: (): void => {
        retireEntry(entry);
      },
    });
    Object.assign(entry, {
      instanceId,
      owner,
      controller,
      generation,
      onOwnerAbort,
      source,
      lease,
      retired: false,
    });
    owner.signal.addEventListener('abort', onOwnerAbort, { once: true });
    // Publish the replacement and install its owner listener before aborting
    // the old generation. A native owner abort callback may synchronously
    // register another generation; map identity in retireEntry then preserves
    // that latest registration instead of overwriting it after the callback.
    entries.set(instanceId, entry);

    if (previous) {
      retireEntry(previous);
    }

    // The owner cannot change between the checks above in a single-threaded
    // call, but an already-fired signal must still be observed before return.
    if (
      !entry.retired
      && entries.get(instanceId) === entry
      && (owner.signal.aborted || owner.isCurrent() !== true)
    ) {
      retireEntry(entry);
      throw new Error('Environment source owner retired during registration.');
    }
    return lease;
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    for (const entry of [...entries.values()]) {
      retireEntry(entry);
    }
  };

  return Object.freeze({ current, invalidate, register, dispose });
}
