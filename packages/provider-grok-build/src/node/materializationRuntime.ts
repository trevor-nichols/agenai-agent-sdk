// ------------------------------------------------------------------------------------------------
//                materializationRuntime.ts - Grok Build session materialization runtime and turn reservations
// ------------------------------------------------------------------------------------------------

import type { AgentProviderSessionContext } from '@agen-ai/agent-runtime';

import type { ProviderSessionIdentity } from '@agen-ai/provider-kit';
import {
  createSessionMaterializationLifecycle,
  type SessionMaterializationLifecycle,
} from '@agen-ai/provider-kit';
import { createGrokBuildCollaborationGraph } from './collaboration.js';
import type { GrokBuildSessionObservations } from './mapperTypes.js';
import { normalizeLifecycleFailure, startupProcessFailure, translateConfigurationOpeningFailure, translateLifecycleError } from './materializationFailures.js';
import type {
  GrokBuildSessionMaterializationRuntime,
  GrokBuildSessionTurnReservation,
} from './sessionContracts.js';
import type {
  GrokBuildMaterializedSession,
  GrokBuildSessionMaterializer,
} from './sessionMaterializer.js';
import { assertGrokBuildPermissionMode, type GrokBuildSessionSettings, type GrokBuildSessionSettingsMemory } from './sessionSettings.js';
import type { GrokBuildEffortOmission } from './effortOmissions.js';
import { accessFrom, createGrokBuildTurnReservation, GrokBuildSessionRuntimeError, type GrokBuildTurnOwner } from './turnReservation.js';

export { GrokBuildSessionRuntimeError } from './turnReservation.js';


// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CreateGrokBuildSessionMaterializationRuntimeInput {
  readonly context: ProviderSessionIdentity;
  readonly workingDirectory: string;
  readonly materialize: GrokBuildSessionMaterializer;
  /** The member's current selections, applied whenever the session materializes. */
  readonly settings?: () => GrokBuildSessionSettings;
  readonly settingsMemory?: GrokBuildSessionSettingsMemory;
  readonly observations?: Omit<GrokBuildSessionObservations, 'sessionState'>;
  readonly onLifecycleFailure?: (
    context: ProviderSessionIdentity,
    error: Error,
  ) => void | Promise<void>;
}

export type GrokBuildSessionMaterializationRuntimeFactory = (
  input: CreateGrokBuildSessionMaterializationRuntimeInput,
) => GrokBuildSessionMaterializationRuntime;


function assertSessionBinding(
  expected: ProviderSessionIdentity,
  command: AgentProviderSessionContext,
): void {
  if (expected.sessionId !== command.sessionId) {
    throw new GrokBuildSessionRuntimeError(
      'grok_build_session_context_mismatch',
    );
  }
}

// ------------------------------------------------------------------------------------------------
//                Runtime
// ------------------------------------------------------------------------------------------------

export function createGrokBuildSessionMaterializationRuntime(
  input: CreateGrokBuildSessionMaterializationRuntimeInput,
): GrokBuildSessionMaterializationRuntime {
  const owner: GrokBuildTurnOwner = {
    turnOwner: null, waitingForUser: false, materializedFailure: null, failureObserver: null,
  };
  let materializationRevision = 0;
  // Controlled sessions are bound to the first process, even after its failure watcher removes it.
  let controlled = false;
  let selectionOmissions: GrokBuildEffortOmission[] | undefined;
  // Even an unobserved runtime owns a graph bound to exactly one native session.
  const observations = input.observations ?? Object.freeze({
    collaboration: createGrokBuildCollaborationGraph(), settings: () => undefined,
  });
  let lifecycle: SessionMaterializationLifecycle<GrokBuildMaterializedSession>;
  const failureStops = new WeakMap<GrokBuildMaterializedSession, Promise<void>>();
  const stopFailedMaterialization = (owned: GrokBuildMaterializedSession): Promise<void> => {
    if (lifecycle.current() !== owned) return Promise.resolve();
    let stopping = failureStops.get(owned);
    if (!stopping) {
      stopping = lifecycle.stop();
      failureStops.set(owned, stopping);
    }
    return stopping;
  };

  const notifyFailure = async (error: Error): Promise<void> => {
    try {
      await input.onLifecycleFailure?.(input.context, error);
    } catch {
      // Detached lifecycle reporting must not create an unhandled rejection.
    }
  };

  try {
    lifecycle = createSessionMaterializationLifecycle({
      materialize: async ({
        providerConversationId,
        onProviderConversationCreated,
        signal,
      }) => {
        if (controlled) throw new GrokBuildSessionRuntimeError('grok_build_controlled_session_ended');
        try {
          const opened = await input.materialize({
            sessionId: input.context.sessionId,
            workingDirectory: input.workingDirectory,
            providerThreadId: providerConversationId,
            ...(onProviderConversationCreated
              ? { onProviderThreadCreated: onProviderConversationCreated }
              : {}),
            ...(input.settings ? { settings: input.settings() } : {}),
            ...(input.settingsMemory ? { settingsMemory: input.settingsMemory } : {}),
            ...(selectionOmissions === undefined ? {} : { effortOmissions: selectionOmissions }),
            signal,
          });
          controlled = !!opened.control;
          return opened;
        } catch (error) {
          // A session that never started has no failure watcher, so its Grok failure is reported here, once per start.
          const processFailure = startupProcessFailure(error);
          if (processFailure) await notifyFailure(processFailure);
          throw error;
        }
      },
      providerConversationIdOf: (session) => session.providerThreadId,
      disposeMaterialized: (session) => session.dispose(),
      assertReusable: (session) => session.assertAuthority(),
      onPublished(session) {
        observations.collaboration.bindMainSession(session.providerThreadId);
        materializationRevision += 1;
        owner.materializedFailure = null;
        void session.failure
          .then(async (error) => {
            // A turn that saw the failure first is already stopping the session: the stop below joins it, and the
            // failure is still reported once.
            if (lifecycle.isCurrent(session)) {
              owner.materializedFailure = error;
              try {
                owner.failureObserver?.(error);
              } catch (observerError) {
                await notifyFailure(
                  normalizeLifecycleFailure(
                    observerError,
                    'grok_build_turn_failure_observer_failed',
                  ),
                );
              }
            }
            try {
              await stopFailedMaterialization(session);
            } catch (cleanupError) {
              await notifyFailure(
                normalizeLifecycleFailure(
                  cleanupError,
                  'grok_build_session_cleanup_failed',
                ),
              );
            }
            await notifyFailure(error);
          })
          .catch((error) =>
            notifyFailure(
              normalizeLifecycleFailure(
                error,
                'grok_build_session_failure_watcher_failed',
              ),
            ),
          );
      },
      onStopped() {
        owner.turnOwner = null;
        owner.waitingForUser = false;
        owner.failureObserver = null;
      },
    });
  } catch (error) {
    translateLifecycleError(error);
  }

  const ensureMaterialized = async (
    command: AgentProviderSessionContext,
    providerThreadId: string | null,
    onProviderThreadCreated?: (providerThreadId: string) => void,
  ): Promise<GrokBuildMaterializedSession> => {
    assertSessionBinding(input.context, command);
    try {
      return await lifecycle.ensureStarted(
        providerThreadId,
        command.signal,
        onProviderThreadCreated,
      );
    } catch (error) {
      translateLifecycleError(error);
    }
  };

  const prepareTurn = async (
    command: AgentProviderSessionContext,
    providerThreadId: string | null,
    expectedEnvironment?: GrokBuildMaterializedSession['environment'],
  ): Promise<GrokBuildSessionTurnReservation> => {
    assertSessionBinding(input.context, command);
    const owned = controlled || expectedEnvironment ? lifecycle.current() : await ensureMaterialized(command, providerThreadId);
    if (!owned || (expectedEnvironment && owned.environment !== expectedEnvironment)) {
      throw new GrokBuildSessionRuntimeError('grok_build_environment_materialization_changed');
    }
    if (controlled && (!owned.control || owned.resumed || providerThreadId !== owned.control.nativeSessionId
      || owned.providerThreadId !== providerThreadId || command.workingDirectory !== owned.control.workingDirectory)) {
      throw new GrokBuildSessionRuntimeError('grok_build_session_context_mismatch');
    }
    if (owner.turnOwner) {
      throw new GrokBuildSessionRuntimeError('grok_build_turn_already_active');
    }
    if (!lifecycle.isCurrent(owned)) {
      throw new GrokBuildSessionRuntimeError(
        'grok_build_turn_admission_invalid',
      );
    }
    const turnOwner = Symbol('grok-build-turn-owner');
    owner.turnOwner = turnOwner;
    owner.waitingForUser = false;
    const ownsTurn = () =>
      owner.turnOwner === turnOwner && lifecycle.isCurrent(owned);
    try {
      await owned.assertAuthority();
      if (!ownsTurn()) {
        throw new GrokBuildSessionRuntimeError(
          'grok_build_turn_admission_invalid',
        );
      }
    } catch (error) {
      if (owner.turnOwner === turnOwner) {
        owner.turnOwner = null;
        owner.waitingForUser = false;
      }
      throw error;
    }
    return createGrokBuildTurnReservation({
      owner, turnOwner, owned, ownsTurn, notifyFailure,
      access: accessFrom(owned, materializationRevision, observations),
      async joinOwnedDisposal() {
        if (lifecycle.current() !== owned) return true;
        if (lifecycle.isCurrent(owned)) return false;
        await (failureStops.get(owned) ?? lifecycle.stop());
        return true;
      },
    });
  };

  const runtime: GrokBuildSessionMaterializationRuntime = {
    current() {
      const session = lifecycle.current();
      return session && lifecycle.isCurrent(session) ? accessFrom(session, materializationRevision, observations) : null;
    },
    context: input.context,
    async ensureStarted(command, providerThreadId, onProviderThreadCreated) {
      return accessFrom(
        await ensureMaterialized(
          command,
          providerThreadId,
          onProviderThreadCreated,
        ),
        materializationRevision,
        observations,
      );
    },
    prepareTurn,
    async beginTurn(command, providerThreadId, route) {
      const reservation = await prepareTurn(command, providerThreadId);
      try {
        await reservation.activate(route);
        return reservation;
      } catch (error) {
        await reservation.complete().catch(() => undefined);
        throw error;
      }
    },
    async applySettings(command, providerThreadId, onProviderExecutionStarted, selection) {
      assertSessionBinding(input.context, command);
      if (controlled) throw new GrokBuildSessionRuntimeError('grok_build_controlled_session_fixed');
      command.signal?.throwIfAborted();
      if (owner.turnOwner) throw new GrokBuildSessionRuntimeError('grok_build_turn_already_active');
      const settings = input.settings?.() ?? {};
      const current = lifecycle.current();
      if (current && lifecycle.isCurrent(current) && current.launchPermissionMode === settings.permissionMode) {
        assertGrokBuildPermissionMode(settings.permissionMode, current.sessionState().permissionMode);
        await current.applySettings(settings, command.signal, onProviderExecutionStarted, selection);
        return;
      }
      onProviderExecutionStarted();
      await lifecycle.stop();
      selectionOmissions = selection.omissions;
      try {
        await ensureMaterialized(command, providerThreadId).catch(translateConfigurationOpeningFailure);
      } finally {
        selectionOmissions = undefined;
      }
    },
    pendingEffortOmissions: () => input.settingsMemory?.effortOmissions.pendingTurn ?? [],
    stop: () => lifecycle.stop(),
    dispose: () => lifecycle.dispose(),
    inspect: () => {
      const materialized = lifecycle.current();
      const inspection = lifecycle.inspect();
      return Object.freeze({
        state: inspection.state,
        providerThreadId: inspection.providerConversationId,
        activeTurn: owner.turnOwner !== null,
        waitingForUser: owner.waitingForUser,
        activeReverseRequestsOrInference:
          owner.turnOwner !== null ||
          (materialized ? !materialized.isIdle() : false),
      });
    },
  };
  return Object.freeze(runtime);
}

