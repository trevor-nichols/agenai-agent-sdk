// ------------------------------------------------------------------------------------------------
//                sessionMaterializationLifecycle.ts - One session's native runtime lifetime
// ------------------------------------------------------------------------------------------------

import { createAbortScope } from './abortScope.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type SessionMaterializationLifecycleState =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'disposed';

export type SessionMaterializationLifecycleErrorKind =
  | 'disposed'
  | 'provider_conversation_mismatch'
  | 'start_canceled'
  | 'start_conflict';

export class SessionMaterializationLifecycleError extends Error {
  constructor(readonly kind: SessionMaterializationLifecycleErrorKind) {
    super(`Session materialization lifecycle ${kind.replaceAll('_', ' ')}.`);
    this.name = 'SessionMaterializationLifecycleError';
  }
}

export interface SessionMaterializeInput {
  readonly providerConversationId: string | null;
  readonly onProviderConversationCreated?: (
    providerConversationId: string,
  ) => void;
  readonly signal: AbortSignal;
}

export interface SessionMaterializationLifecycleInspection {
  readonly state: SessionMaterializationLifecycleState;
  readonly providerConversationId: string | null;
}

export interface SessionMaterializationLifecycle<TMaterialized> {
  readonly ensureStarted: (
    providerConversationId: string | null,
    callerSignal?: AbortSignal,
    onProviderConversationCreated?: (
      providerConversationId: string,
    ) => void,
  ) => Promise<TMaterialized>;
  readonly stop: () => Promise<void>;
  readonly dispose: () => Promise<void>;
  readonly stopIfCurrent: (materialized: TMaterialized) => Promise<boolean>;
  readonly isCurrent: (materialized: TMaterialized) => boolean;
  readonly current: () => TMaterialized | null;
  readonly inspect: () => SessionMaterializationLifecycleInspection;
}

export interface CreateSessionMaterializationLifecycleInput<TMaterialized> {
  readonly materialize: (
    input: SessionMaterializeInput,
  ) => Promise<TMaterialized>;
  readonly providerConversationIdOf: (
    materialized: TMaterialized,
  ) => string;
  readonly disposeMaterialized: (
    materialized: TMaterialized,
  ) => Promise<void>;
  readonly assertReusable: (
    materialized: TMaterialized,
  ) => void | Promise<void>;
  readonly onPublished: (materialized: TMaterialized) => void;
  readonly onStopped: () => void;
}

// ------------------------------------------------------------------------------------------------
//                Lifecycle
// ------------------------------------------------------------------------------------------------

export function createSessionMaterializationLifecycle<TMaterialized>(
  input: CreateSessionMaterializationLifecycleInput<TMaterialized>,
): SessionMaterializationLifecycle<TMaterialized> {
  let state: SessionMaterializationLifecycleState = 'stopped';
  let committedProviderConversationId: string | null = null;
  let materialized: TMaterialized | null = null;
  let startPromise: Promise<TMaterialized> | null = null;
  let startController: AbortController | null = null;
  let pendingProviderConversationId: string | null = null;
  let stopPromise: Promise<void> | null = null;
  let disposeRequested = false;

  const stopMaterialized = async (permanent: boolean): Promise<void> => {
    if (permanent) disposeRequested = true;
    if (state === 'disposed') return;
    if (stopPromise) return stopPromise;
    if (state === 'stopped' && !materialized && !startPromise) {
      if (disposeRequested) state = 'disposed';
      return;
    }

    state = 'stopping';
    const pendingStart = startPromise;
    const pendingStartController = startController;
    const attempt = (async () => {
      if (pendingStart) {
        pendingStartController?.abort('session_materialization_stop_requested');
        await pendingStart.catch(() => undefined);
      }
      const owned = materialized;
      if (owned) {
        await input.disposeMaterialized(owned);
        if (materialized === owned) materialized = null;
      }
      input.onStopped();
      state = disposeRequested ? 'disposed' : 'stopped';
    })();
    stopPromise = attempt;
    try {
      await attempt;
    } finally {
      if (stopPromise === attempt) stopPromise = null;
    }
  };

  const cleanupRejectedStart = async (
    started: TMaterialized,
    kind: 'provider_conversation_mismatch' | 'start_canceled',
  ): Promise<never> => {
    materialized = started;
    state = 'stopping';
    await input.disposeMaterialized(started);
    if (materialized === started) materialized = null;
    if (!stopPromise) state = 'stopped';
    throw new SessionMaterializationLifecycleError(kind);
  };

  const ensureStarted = async (
    providerConversationId: string | null,
    callerSignal?: AbortSignal,
    onProviderConversationCreated?: (
      providerConversationId: string,
    ) => void,
  ): Promise<TMaterialized> => {
    if (state === 'disposed') {
      throw new SessionMaterializationLifecycleError('disposed');
    }
    if (stopPromise) {
      await stopPromise;
      return ensureStarted(
        providerConversationId,
        callerSignal,
        onProviderConversationCreated,
      );
    }
    if (state === 'stopping') {
      await stopMaterialized(disposeRequested);
      return ensureStarted(
        providerConversationId,
        callerSignal,
        onProviderConversationCreated,
      );
    }
    if (
      committedProviderConversationId &&
      providerConversationId &&
      committedProviderConversationId !== providerConversationId
    ) {
      throw new SessionMaterializationLifecycleError(
        'provider_conversation_mismatch',
      );
    }
    if (state === 'starting' && startPromise) {
      if (providerConversationId !== pendingProviderConversationId) {
        throw new SessionMaterializationLifecycleError('start_conflict');
      }
      return startPromise;
    }
    if (!committedProviderConversationId && providerConversationId) {
      committedProviderConversationId = providerConversationId;
    }
    if (state === 'running' && materialized) {
      const owned = materialized;
      await input.assertReusable(owned);
      if (state !== 'running' || materialized !== owned) {
        return ensureStarted(
          providerConversationId,
          callerSignal,
          onProviderConversationCreated,
        );
      }
      return owned;
    }

    state = 'starting';
    pendingProviderConversationId = committedProviderConversationId;
    startController = new AbortController();
    const materializeAbort = createAbortScope({
      ownerSignal: startController.signal,
      callerSignal,
    });
    const attempt = (async () => {
      try {
        const started = await input.materialize({
          providerConversationId: committedProviderConversationId,
          ...(onProviderConversationCreated
            ? { onProviderConversationCreated }
            : {}),
          signal: materializeAbort.signal,
        });
        if (materializeAbort.signal.aborted) {
          return cleanupRejectedStart(started, 'start_canceled');
        }
        const startedProviderConversationId =
          input.providerConversationIdOf(started);
        if (
          committedProviderConversationId &&
          startedProviderConversationId !== committedProviderConversationId
        ) {
          return cleanupRejectedStart(
            started,
            'provider_conversation_mismatch',
          );
        }
        committedProviderConversationId = startedProviderConversationId;
        materialized = started;
        state = 'running';
        input.onPublished(started);
        return started;
      } catch (error) {
        if (materialized) {
          state = 'stopping';
        } else if (!stopPromise) {
          state = 'stopped';
        }
        throw error;
      } finally {
        materializeAbort.dispose();
        startPromise = null;
        startController = null;
        pendingProviderConversationId = null;
      }
    })();
    startPromise = attempt;
    return attempt;
  };

  const lifecycle: SessionMaterializationLifecycle<TMaterialized> = {
    ensureStarted,
    stop: () => stopMaterialized(false),
    dispose: () => stopMaterialized(true),
    async stopIfCurrent(owned) {
      if (state !== 'running' || materialized !== owned) return false;
      await stopMaterialized(false);
      return true;
    },
    isCurrent: (owned) => state === 'running' && materialized === owned,
    current: () => materialized,
    inspect: () =>
      Object.freeze({
        state,
        providerConversationId: committedProviderConversationId,
      }),
  };
  return Object.freeze(lifecycle);
}
