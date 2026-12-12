// ------------------------------------------------------------------------------------------------
//                instance.ts - Instance-scoped Codex environment discovery - Dependencies: instance reads, snapshot
// ------------------------------------------------------------------------------------------------

import { callCodexApplication } from '../applicationCallbacks.js';
import { waitForCodexCaller } from '../client/joinedCall.js';
import type { AgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import type {
  AgentEnvironmentDiscoveryInput,
  AgentEnvironmentDiscoveryPort,
} from '@agen-ai/agent-runtime';

import type { ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import type { ProviderEnvironmentSource } from '@agen-ai/provider-kit/node';
import type { CodexDisplay } from '../displayText.js';
import {
  INSTANCE_DISPOSED,
  INSTANCE_ENVIRONMENT_DOMAINS,
  READ_IN_PROGRESS,
  SOURCE_CHANGED,
  assertSourceLease,
  nextRevision,
  snapshotSemanticFingerprint,
  type CachedEnvironmentSnapshot,
  type ClientCleanupAttempt,
  type OpenedCodexEnvironmentClient,
} from './instanceReads.js';
import { readCodexNativeEnvironment } from './read.js';
import { createCodexEnvironmentSnapshot } from './snapshot.js';

export interface CreateCodexInstanceEnvironmentInput {
  readonly source: ProviderEnvironmentSource;
  /**
   * Opens one uninitialized native app-server client for this read. The
   * callback is intentionally omitted from the value passed to this function;
   * provider-start accounting begins at the first discovery RPC below.
   */
  readonly openClient: (
    read: AgentEnvironmentDiscoveryInput,
  ) => Promise<OpenedCodexEnvironmentClient>;
  readonly now?: () => Date;
  readonly display?: CodexDisplay;
  /** Each request after the environment process's handshake waits no longer. */
  readonly requestTimeoutMs?: number;
}

export interface CodexInstanceEnvironment {
  readonly port: AgentEnvironmentDiscoveryPort;
  readonly dispose: () => Promise<void>;
}

export function createCodexInstanceEnvironment(
  input: CreateCodexInstanceEnvironmentInput,
): CodexInstanceEnvironment {
  if (!input || typeof input !== 'object') {
    throw new TypeError('Codex instance environment input is required.');
  }
  if (!input.source || typeof input.source.current !== 'function') {
    throw new TypeError('Codex instance environment source is required.');
  }
  if (typeof input.openClient !== 'function') {
    throw new TypeError('Codex instance environment client opener is required.');
  }

  const now = input.now ?? (() => new Date());
  const lifetime = new AbortController();
  let disposed = false;
  let cache: CachedEnvironmentSnapshot | null = null;
  let cacheEpoch = 0;
  let activeRead: Promise<AgentEnvironmentSnapshot> | null = null;
  let pendingCleanup: OpenedCodexEnvironmentClient | null = null;
  let disposePromise: Promise<void> | null = null;

  function clearCache(): void {
    if (cache === null) return;
    cache = null;
    cacheEpoch += 1;
  }

  function sourceChanged(lease: ProviderEnvironmentSourceLease): never {
    if (cache?.sourceGeneration === lease.generation) clearCache();
    throw new Error(SOURCE_CHANGED);
  }

  function assertCurrent(
    lease: ProviderEnvironmentSourceLease,
    signal: AbortSignal,
  ): void {
    if (disposed) throw new Error(INSTANCE_DISPOSED);
    let current = false;
    try {
      current = !lease.signal.aborted
        && lease.isCurrent()
        && input.source.current() === lease;
    } catch {
      current = false;
    }
    if (!current) sourceChanged(lease);
    signal.throwIfAborted();
  }

  function sourceForRead(): ProviderEnvironmentSourceLease {
    if (disposed) throw new Error(INSTANCE_DISPOSED);
    let lease: ProviderEnvironmentSourceLease;
    try {
      lease = assertSourceLease(input.source);
    } catch (error) {
      clearCache();
      throw error;
    }
    if (cache && cache.sourceGeneration !== lease.generation) clearCache();
    return lease;
  }

  async function attemptClientCleanup(
    opened: OpenedCodexEnvironmentClient,
  ): Promise<ClientCleanupAttempt> {
    try {
      await opened.close();
    } catch (error) {
      pendingCleanup = opened;
      return { failed: true, error };
    }
    if (pendingCleanup === opened) pendingCleanup = null;
    return { failed: false };
  }

  async function retryPendingCleanup(): Promise<void> {
    const pending = pendingCleanup;
    if (!pending) return;
    const result = await attemptClientCleanup(pending);
    if (result.failed) throw result.error;
  }

  function readEnvironment(
    read: AgentEnvironmentDiscoveryInput,
  ): Promise<AgentEnvironmentSnapshot> {
    read.signal.throwIfAborted();
    if (disposed) return Promise.reject(new Error(INSTANCE_DISPOSED));
    if (activeRead) return Promise.reject(new Error(READ_IN_PROGRESS));

    const lease = sourceForRead();
    if (cache && cache.environmentId !== read.environmentId) clearCache();
    const operationEpoch = cacheEpoch;
    const signal = AbortSignal.any([
      read.signal,
      lifetime.signal,
      lease.signal,
    ]);

    const operation = (async (): Promise<AgentEnvironmentSnapshot> => {
      let opened: OpenedCodexEnvironmentClient | null = null;
      let candidate: AgentEnvironmentSnapshot | null = null;
      let candidateFingerprint: string | null = null;
      let failure: unknown;
      let failed = false;

      try {
        assertCurrent(lease, signal);
        if (pendingCleanup !== null) await retryPendingCleanup();
        assertCurrent(lease, signal);
        const { onProviderExecutionStarted: _ignored, ...clientRead } = read;
        opened = await input.openClient({ ...clientRead, signal });
        assertCurrent(lease, signal);
        if (
          !opened
          || typeof opened.close !== 'function'
          || !opened.client
          || typeof opened.client.initialize !== 'function'
        ) {
          throw new TypeError('Codex environment client opener returned an invalid client.');
        }
        await opened.client.initialize(signal);
        assertCurrent(lease, signal);

        const onProviderExecutionStarted = (): void => {
          assertCurrent(lease, signal);
          callCodexApplication(() => read.onProviderExecutionStarted?.());
          assertCurrent(lease, signal);
        };
        const native = await readCodexNativeEnvironment({
          client: opened.client,
          workingDirectory: opened.workingDirectory,
          signal,
          onProviderExecutionStarted,
          ...(input.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: input.requestTimeoutMs }),
        });
        assertCurrent(lease, signal);

        const previous = cache
          && cache.environmentId === read.environmentId
          && cache.sourceGeneration === lease.generation
          ? cache
          : null;
        const provisionalRevision = previous?.revision ?? 1;
        const observedAt = now().toISOString();
        const snapshotAt = (revision: number) => createCodexEnvironmentSnapshot({
          environmentId: read.environmentId,
          revision,
          observedAt,
          extent: 'workspace_discovery',
          native,
          invocationQualified: () => false,
          ...(input.display === undefined ? {} : { display: input.display }),
        });
        const provisional = snapshotAt(provisionalRevision);
        const fingerprint = snapshotSemanticFingerprint(provisional);
        const revision = nextRevision(previous, fingerprint);
        candidate = revision === provisionalRevision ? provisional : snapshotAt(revision);
        candidateFingerprint = fingerprint;
        assertCurrent(lease, signal);
        if (operationEpoch !== cacheEpoch) throw new Error(SOURCE_CHANGED);
      } catch (error) {
        failure = error;
        failed = true;
      }

      let cleanupAttempt: ClientCleanupAttempt | null = null;
      if (opened) {
        cleanupAttempt = await attemptClientCleanup(opened);
      }

      if (failed) {
        if (cleanupAttempt?.failed) {
          throw new AggregateError(
            [failure, cleanupAttempt.error],
            'Codex instance environment read and client cleanup both failed.',
          );
        }
        throw failure;
      }
      if (cleanupAttempt?.failed) throw cleanupAttempt.error;
      if (!candidate || candidateFingerprint === null) {
        throw new Error('Codex instance environment read produced no snapshot.');
      }

      // Closing the client is an awaited lifecycle boundary. Recheck the
      // source after it so a read cannot publish while its native client is
      // being retired.
      assertCurrent(lease, signal);
      if (operationEpoch !== cacheEpoch) throw new Error(SOURCE_CHANGED);
      cache = Object.freeze({
        environmentId: read.environmentId,
        sourceGeneration: lease.generation,
        revision: candidate.revision,
        semanticFingerprint: candidateFingerprint,
      });
      return candidate;
    })();

    activeRead = operation;
    void operation.then(
      () => {
        if (activeRead === operation) activeRead = null;
      },
      () => {
        if (activeRead === operation) activeRead = null;
      },
    );
    return waitForCodexCaller(operation, read.signal);
  }

  const port: AgentEnvironmentDiscoveryPort = Object.freeze({
    kind: 'read',
    domains: INSTANCE_ENVIRONMENT_DOMAINS,
    readEnvironment,
  });

  function dispose(): Promise<void> {
    if (disposePromise) return disposePromise;
    disposed = true;
    lifetime.abort('codex_instance_environment_disposed');
    clearCache();
    const pending = activeRead;
    disposePromise = (async () => {
      if (pending) await Promise.allSettled([pending]);
      await retryPendingCleanup();
    })().catch((error: unknown) => {
      disposePromise = null;
      throw error;
    });
    return disposePromise;
  }

  return Object.freeze({ port, dispose });
}
