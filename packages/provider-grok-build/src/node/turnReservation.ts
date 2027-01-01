// ------------------------------------------------------------------------------------------------
//                turnReservation.ts - Exclusive ownership of a turn on one live materialization
// ------------------------------------------------------------------------------------------------

import type { GrokBuildSessionObservations } from './mapperTypes.js';
import type { GrokBuildSessionRuntimeAccess, GrokBuildSessionTurnReservation } from './sessionContracts.js';
import type { GrokBuildMaterializedSession } from './nativeContracts.js';
import type { GrokBuildTurnRoute } from './turnRouter.js';

export class GrokBuildSessionRuntimeError extends Error {
  constructor(readonly reasonCode: string) {
    super('Grok Build session runtime transition failed.');
    this.name = 'GrokBuildSessionRuntimeError';
  }
}


export function accessFrom(
  session: GrokBuildMaterializedSession,
  materializationRevision: number,
  observations: Omit<GrokBuildSessionObservations, 'sessionState'>,
): GrokBuildSessionRuntimeAccess {
  return Object.freeze({
    ...(session.control && { control: session.control }),
    providerThreadId: session.providerThreadId,
    materializationRevision,
    resumed: session.resumed,
    attestation: session.attestation,
    workspaceRoot: session.workspaceRoot,
    contextUsage: session.contextUsage,
    ...(session.tokenUsage ? { tokenUsage: session.tokenUsage } : {}),
    environment: session.environment,
    observations: Object.freeze({
      ...observations,
      // The running Grok listed its own models at initialize; the instance-wide list may not be read yet.
      settings: () => session.attestation.settings.models.length > 0 ? session.attestation.settings : observations.settings(),
      sessionState: session.sessionState,
    }),
    sessionState: session.sessionState,
    modeObservation: session.modeObservation,
    setMode: session.setMode,
  });
}

export interface GrokBuildTurnOwner {
  turnOwner: symbol | null;
  waitingForUser: boolean;
  materializedFailure: Error | null;
  failureObserver: ((error: Error) => void) | null;
}

export function createGrokBuildTurnReservation(input: {
  readonly owner: GrokBuildTurnOwner;
  readonly turnOwner: symbol;
  readonly owned: GrokBuildMaterializedSession;
  readonly access: GrokBuildSessionRuntimeAccess;
  readonly ownsTurn: () => boolean;
  readonly joinOwnedDisposal: () => Promise<boolean>;
  readonly notifyFailure: (error: Error) => Promise<void>;
}): GrokBuildSessionTurnReservation {
  const { owner, turnOwner, owned, access, ownsTurn, joinOwnedDisposal, notifyFailure } = input;
  let activeRoute: GrokBuildTurnRoute | null = null;
  let unbind: (() => void) | null = null;
  let completion: Promise<void> | null = null;
  let cancellation: Promise<void> | null = null;
  let activationPending = false;
  let failureObserver: ((error: Error) => void) | null = null;
  // The session may be stopped between the asynchronous idle check and the queued stdin write.
  owned.control?.guard(() => {
    if (!owned.control?.sent() && (completion || cancellation || owner.materializedFailure || !ownsTurn() || !owned.isIdle())) {
      throw new GrokBuildSessionRuntimeError('grok_build_turn_admission_invalid');
    }
  });
  const releaseFailureObserver = () => {
    if (owner.failureObserver === failureObserver)
      owner.failureObserver = null;
    failureObserver = null;
  };
  const cancelActiveOperations = () => {
    cancellation ??= activeRoute ? owned.cancelActiveOperations() : Promise.resolve();
    return cancellation;
  };
  const complete = () => {
    completion ??= (async () => {
      try {
        await owned.drainOnExit();
        if (await joinOwnedDisposal()) return;
        let boundaryFailure: { error: unknown } | undefined;
        try {
          if (cancellation) await cancellation;
        } catch (error) {
          boundaryFailure = { error };
        }
        const disposed = await joinOwnedDisposal();
        if (boundaryFailure && !disposed) throw boundaryFailure.error;
      } finally {
        unbind?.();
        unbind = null;
        activeRoute = null;
        if (owner.turnOwner === turnOwner) {
          owner.turnOwner = null;
          owner.waitingForUser = false;
        }
        releaseFailureObserver();
      }
    })();
    return completion;
  };
  return Object.freeze({
    ...access,
    client: owned.client,
    prompt: owned.prompt,
    readBranchPosition: owned.readBranchPosition,
    drainOnExit: owned.drainOnExit,
    reportFailure: owned.reportFailure,
    takeUnrestoredSettings: owned.takeUnrestoredSettings,
    takeIgnoredResponses: owned.takeIgnoredResponses,
    routeFailure(observer: (error: Error) => void) {
      if (
        completion ||
        failureObserver ||
        owner.failureObserver ||
        (!ownsTurn() && !owner.materializedFailure)
      ) {
        throw new GrokBuildSessionRuntimeError(
          'grok_build_turn_failure_route_invalid',
        );
      }
      failureObserver = observer;
      owner.failureObserver = observer;
      const knownFailure = owner.materializedFailure;
      if (knownFailure) {
        queueMicrotask(() => {
          if (owner.failureObserver !== observer) return;
          try {
            observer(knownFailure);
          } catch (error) {
            void notifyFailure(
              error instanceof Error
                ? error
                : new GrokBuildSessionRuntimeError(
                    'grok_build_turn_failure_observer_failed',
                  ),
            );
          }
        });
      }
    },
    cancelActiveOperations,
    async activate(route: GrokBuildTurnRoute) {
      if (
        completion ||
        cancellation ||
        activeRoute ||
        activationPending ||
        !ownsTurn()
      ) {
        throw new GrokBuildSessionRuntimeError(
          'grok_build_turn_activation_invalid',
        );
      }
      activationPending = true;
      try {
        await owned.assertAuthority();
        if (completion || cancellation || activeRoute || !ownsTurn()) {
          throw new GrokBuildSessionRuntimeError(
            'grok_build_turn_activation_invalid',
          );
        }
        unbind = owned.bindTurnRoute(route);
        activeRoute = route;
      } finally {
        activationPending = false;
      }
    },
    waitForUser() {
      if (!ownsTurn() || !activeRoute || completion) {
        throw new GrokBuildSessionRuntimeError(
          'grok_build_turn_lease_settled',
        );
      }
      owner.waitingForUser = true;
    },
    resume() {
      if (!ownsTurn() || !activeRoute || completion || !owner.waitingForUser) {
        throw new GrokBuildSessionRuntimeError(
          'grok_build_turn_resume_invalid',
        );
      }
      owner.waitingForUser = false;
    },
    complete,
  });
}
