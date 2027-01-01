// ------------------------------------------------------------------------------------------------
//                sessionPorts.ts - Ports for an opened Grok Build session
// ------------------------------------------------------------------------------------------------

import type {
  AgentManagedContentCatalog,
  AgentSessionBinding,
} from '@agen-ai/agent-protocol';
import {
  type AgentProviderApplyConfigurationSelectionInput,
  type AgentProviderOutput,
  type AgentProviderInvokeOperationInput,
  type AgentProviderSession,
  type AgentProviderSessionContext,
} from '@agen-ai/agent-runtime';

import { type ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { withGrokBuildDisplayPolicy } from './displayText.js';
import { captureGrokBuildTurn } from './controls/prompt.js';
import type { GrokBuildSessionMaterializationRuntime } from './sessionContracts.js';
import {
  runGrokBuildTurn,
} from './turnRunner.js';
import { steerGrokBuildTurn } from './steering.js';
import { resolveGrokBuildTurnRequest } from './resolveRequest.js';
import {
  GROK_BUILD_OPERATION_CATALOG,
} from './interactionCatalog.js';
import { invokeGrokBuildSessionOperation } from './interactionOperations.js';
import { applyGrokBuildConfigurationSelection, createGrokBuildConfigurationCatalog,
  GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY } from './configurationCatalog.js';
import { grokBuildEffortOmissionWarnings, type GrokBuildEffortOmission, type GrokBuildEffortOmissions } from './effortOmissions.js';
import type { GrokBuildEffectiveSettings } from './effectiveSettings.js';
import type { GrokBuildSessionObservations } from './mapperTypes.js';
import { grokBuildSessionSettings, GrokBuildSessionSettingsError, GrokBuildSessionSettingsUncertainError,
  type GrokBuildSelectedEffort } from './sessionSettings.js';
import type {
  GrokBuildProviderTurnState,
} from './turnInitialization.js';

import { publishGrokBuildCollaborationNode } from './publication.js';
import { createGrokBuildSessionInterruption, type GrokBuildStartingTurn } from './sessionInterruption.js';
import {
  GrokBuildSessionRuntimeError,
} from './materializationRuntime.js';

interface CreateGrokBuildProviderSessionInput {
  readonly displayPolicy?: ProviderDisplayPolicy;
  readonly managedContent?: AgentManagedContentCatalog;
  readonly context: AgentProviderSessionContext;
  readonly binding: AgentSessionBinding;
  readonly runtime: GrokBuildSessionMaterializationRuntime;
  readonly configuration: GrokBuildSessionConfiguration;
  readonly effortOmissions: GrokBuildEffortOmissions;
  readonly observations: Omit<GrokBuildSessionObservations, 'sessionState'>;
  readonly effectiveSettings?: () => GrokBuildEffectiveSettings | undefined;
  readonly now: () => Date;
  readonly cancelGraceMs: number;
}

/** The member's selections for one provider session; the materialization reads them each time it starts. */
export interface GrokBuildSessionConfiguration {
  current: AgentProviderSessionContext['configuration'];
}

export function createGrokBuildProviderSession(
  input: CreateGrokBuildProviderSessionInput,
): AgentProviderSession {
  const scoped = <T>(operation: () => T): T => withGrokBuildDisplayPolicy(input.displayPolicy, operation);
  const turnState: GrokBuildProviderTurnState = {
    retainedTurn: null,
    materializationRevision: null,
  };
  let startingTurn: GrokBuildStartingTurn | undefined;
  let configuring = false;
  let configurationUncertain = false;
  let closed = false;
  let closing = false;
  let closeAttempt: Promise<void> | null = null;

  const assertOpen = (): void => {
    if (closed || closing) {
      throw new GrokBuildSessionRuntimeError(
        'grok_build_provider_session_closed',
      );
    }
    if (configurationUncertain) throw new GrokBuildSessionRuntimeError('grok_build_configuration_outcome_uncertain');
  };
  const assertNotConfiguring = (): void => {
    if (configuring) throw new GrokBuildSessionRuntimeError('grok_build_configuration_in_progress');
  };

  /** Until the instance has read Grok's settings, the running Grok's own models are listed without its modes. */
  const effectiveSettings = (): GrokBuildEffectiveSettings | undefined => {
    const instance = input.effectiveSettings?.();
    if (instance) return instance;
    const own = input.runtime.current()?.attestation.settings;
    return own && own.models.length > 0 ? { ...own, permissionModes: [] } : undefined;
  };
  const readConfiguration = () => createGrokBuildConfigurationCatalog({
    effective: effectiveSettings(), configuration: input.configuration.current,
  });

  const interruption = createGrokBuildSessionInterruption({
    context: input.context,
    binding: input.binding,
    runtime: input.runtime,
    turnState,
    startingTurn: () => startingTurn,
    cancelGraceMs: input.cancelGraceMs,
  });

  /** A turn output the boundary refuses fails the turn: the stream ends, and Grok's open requests get its cancel. */
  const runTurn = async function* (
    turnInput: Parameters<AgentProviderSession['startTurn']>[0],
    onPreparationSettled: (result: Promise<void>) => void,
  ): AsyncIterable<AgentProviderOutput> {
    assertOpen();
    yield* runGrokBuildTurn(
      {
        ...input.context,
        configuration: input.configuration.current,
        ...turnInput,
        providerConversationId: input.binding.conversationId,
      },
      {
        runtime: input.runtime,
        state: turnState,
        readConfiguration,
        now: input.now,
        cancelGraceMs: input.cancelGraceMs,
        onPreparationSettled,
      },
    );
  };

  const session: AgentProviderSession = {
    binding: input.binding,
    startTurn(turnInput) {
      assertOpen();
      assertNotConfiguring();
      if (startingTurn || turnState.retainedTurn) throw new GrokBuildSessionRuntimeError('grok_build_retained_turn_conflict');
      if (input.runtime.current()?.control) turnInput = captureGrokBuildTurn(turnInput);
      const preparation = Promise.withResolvers<void>();
      void preparation.promise.catch(() => undefined);
      const starting: GrokBuildStartingTurn = {
        turnId: turnInput.turnId, controller: new AbortController(), prepared: preparation.promise, started: false,
      };
      startingTurn = starting;
      const signal = turnInput.signal ? AbortSignal.any([turnInput.signal, starting.controller.signal]) : starting.controller.signal;
      const outputs = (async function* () {
        starting.started = true;
        try { yield* runTurn({ ...turnInput, signal }, (result) => preparation.resolve(result)); }
        finally {
          preparation.resolve();
          if (startingTurn === starting) startingTurn = undefined;
        }
      })();
      return Object.freeze({ turnId: turnInput.turnId, outputs: {
        [Symbol.asyncIterator]() {
          return {
            next: () => scoped(() => outputs.next()),
            return: () => scoped(() => outputs.return(undefined)),
          };
        },
      },
        async resolveRequest(requestInput: import('@agen-ai/agent-runtime').AgentProviderResolveRequestInput) {
          assertOpen();
          if (turnState.retainedTurn?.mappingContext.turnId !== turnInput.turnId) {
            throw new GrokBuildSessionRuntimeError('grok_build_request_turn_mismatch');
          }
          return resolveGrokBuildTurnRequest({ ...input.context, ...requestInput,
            providerConversationId: input.binding.conversationId }, { state: turnState, now: input.now });
        },
      });
    },
    interruption: {
      kind: 'supported',
      interruptTurn(command) {
        assertOpen();
        return interruption.interruptTurn(command);
      },
    },
    steering: {
      kind: 'supported',
      steerTurn(command) {
        assertOpen();
        if (input.runtime.current()?.control) throw new GrokBuildSessionRuntimeError('grok_build_controlled_session_fixed');
        return scoped(() => steerGrokBuildTurn(turnState.retainedTurn, command));
      },
    },
    configuration: {
      kind: 'selectable',
      listConfiguration() {
        assertOpen();
        return scoped(readConfiguration);
      },
      /** Completed only once Grok applied the value: on the running session, or after a permission-mode restart and load. */
      applyConfigurationSelection: (configurationInput: AgentProviderApplyConfigurationSelectionInput) => scoped(async () => {
        assertOpen();
        if (input.runtime.current()?.control) throw new GrokBuildSessionRuntimeError('grok_build_controlled_session_fixed');
        if (startingTurn || turnState.retainedTurn || configuring) {
          throw new GrokBuildSessionRuntimeError('grok_build_configuration_requires_idle_session');
        }
        const previous = input.configuration.current;
        const { selection } = configurationInput;
        const catalog = readConfiguration();
        const next = applyGrokBuildConfigurationSelection(previous, selection, catalog);
        const effort = selection.key === GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY
          ? grokBuildSessionSettings(next).reasoningEffort : undefined;
        const field = catalog.fields.find(({ key }) => key === selection.key);
        const selectedEffort: GrokBuildSelectedEffort | undefined = effort === undefined ? undefined : {
          value: effort,
          kind: field?.fieldKind === 'single_select' && selection.value.fieldKind === 'single_select'
            && field.currentValue === selection.value.optionId ? 'reselected' : 'changed',
        };
        const omissions: GrokBuildEffortOmission[] = [];
        const warningOutputs = () => {
          if (omissions.length === 0 || configurationInput.signal?.aborted) return {};
          const outputs = grokBuildEffortOmissionWarnings(input.context, input.now().toISOString(), omissions, readConfiguration);
          return outputs.length > 0 ? { outputs } : {};
        };
        let executionStarted = false;
        const start = () => {
          if (executionStarted) return;
          configurationInput.onProviderExecutionStarted?.();
          executionStarted = true;
        };
        configuring = true;
        input.configuration.current = next;
        try {
          await input.runtime.applySettings({
            ...input.context,
            configuration: next,
            ...(configurationInput.signal === undefined ? {} : { signal: configurationInput.signal }),
          }, input.binding.conversationId, start, { selectedEffort, omissions });
          if (!executionStarted) configurationInput.signal?.throwIfAborted();
          start();
          // Pending restore notices keep the set for the interval in which they were decided.
          if (selectedEffort?.kind === 'changed') input.effortOmissions.restores = new Set();
        } catch (error) {
          input.configuration.current = previous;
          if (!executionStarted) configurationInput.signal?.throwIfAborted();
          if (error instanceof GrokBuildSessionSettingsError) {
            start();
            return { status: 'failed', ...warningOutputs(), error: error.failure ?? {
              code: error.reasonCode, message: 'Grok rejected the selected setting and confirmed the previous configuration.',
              category: 'provider', recovery: { kind: 'none' },
            } };
          }
          if (!executionStarted) throw error;
          configurationUncertain = true;
          if (error instanceof GrokBuildSessionSettingsUncertainError) return { status: 'accepted', ...warningOutputs() };
          throw error;
        } finally {
          configuring = false;
        }
        return { status: 'completed', ...warningOutputs() };
      }),
    },
    operations: {
      kind: 'supported',
      listOperations() {
        assertOpen();
        return GROK_BUILD_OPERATION_CATALOG;
      },
      invokeOperation(operationInput: AgentProviderInvokeOperationInput) {
        assertOpen();
        if (input.runtime.current()?.control) throw new GrokBuildSessionRuntimeError('grok_build_controlled_session_fixed');
        assertNotConfiguring();
        if (startingTurn || turnState.retainedTurn !== null) {
          throw new GrokBuildSessionRuntimeError(
            'grok_build_operation_requires_idle_session',
          );
        }
        const { onOutput } = operationInput;
        return scoped(() => invokeGrokBuildSessionOperation({
          context: { ...input.context, configuration: input.configuration.current },
          providerThreadId: input.binding.conversationId,
          runtime: input.runtime,
          invocation: operationInput.invocation,
          observationTurnId: operationInput.observationTurnId,
          ...(operationInput.signal === undefined
            ? {}
            : { signal: operationInput.signal }),
          ...(operationInput.onProviderExecutionStarted === undefined
            ? {}
            : {
                onProviderExecutionStarted:
                  operationInput.onProviderExecutionStarted,
              }),
          ...(onOutput === undefined
            ? {}
            : { onOutput }),
          now: input.now,
          cancelGraceMs: input.cancelGraceMs,
        }));
      },
    },
    managedContent: input.managedContent && input.managedContent.entries.length > 0
      ? { kind: 'supported', listManagedContent: () => { assertOpen(); return input.managedContent!; } }
      : { kind: 'unsupported' },
    environment: input.runtime.current()?.control ? { kind: 'unsupported' } : {
      kind: 'read', domains: ['content', 'commands', 'extensions', 'integrations'],
      readEnvironment(read) {
        assertOpen();
        const current = input.runtime.current();
        if (!current) throw new GrokBuildSessionRuntimeError('grok_build_environment_session_unavailable');
        return scoped(() => current.environment.port.readEnvironment(read));
      },
    },
    collaboration: {
      kind: 'supported',
      spawnCollaboration() {
        throw new GrokBuildSessionRuntimeError('grok_build_collaboration_spawn_unsupported');
      },
      controlCollaboration({ control, onProviderExecutionStarted }) {
        assertOpen();
        const node = input.observations.collaboration.inspect(control.collaborationId);
        if (!node || control.action !== 'inspect') {
          throw new GrokBuildSessionRuntimeError('grok_build_collaboration_control_unsupported');
        }
        onProviderExecutionStarted?.();
        return scoped(() => publishGrokBuildCollaborationNode(node));
      },
    },
    generatedResources: { kind: 'unsupported' },
    close(closeInput) {
      if (closed) return;
      if (closeAttempt) return closeAttempt;
      closing = true;
      const attempt = (async () => {
        const retained = turnState.retainedTurn;
        if (retained) {
          await interruption.closeRetainedTurn(retained, closeInput.reason ?? 'grok_build_session_closed');
        } else startingTurn?.controller.abort(closeInput.reason ?? 'grok_build_session_closed');
        await input.runtime.dispose();
        closed = true;
      })().finally(() => {
        if (closeAttempt === attempt) closeAttempt = null;
      });
      closeAttempt = attempt;
      return attempt;
    },
  };
  return Object.freeze(session);
}

