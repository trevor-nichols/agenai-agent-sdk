import { CodexUnsupportedError } from './client/unoffered.js';
import { callCodexApplication } from './applicationCallbacks.js';
import type { AgentSessionBinding, AgentTurnId } from '@agen-ai/agent-protocol';
import { AgentProviderSessionCleanupError, type AgentProviderApplyConfigurationSelectionInput, type AgentProviderInvokeOperationInput,
  type AgentProviderOutput, type AgentProviderSession } from '@agen-ai/agent-runtime';

import { createSessionMaterializationLifecycle } from '@agen-ai/provider-kit';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';
import { createProviderSessionBinding } from '@agen-ai/provider-kit';
import { applyCodexConfigurationSelection, assertCodexSessionConfiguration, createCodexConfigurationCatalog } from './configurationCatalog.js';
import { CODEX_OPERATION_CATALOG } from './interactionCatalog.js';
import { assertCodexOperationInvocation, invokeCodexSessionOperation } from './interactionOperations.js';
import { createCodexCloseableOutput } from './turn/closeOutput.js';
import type { CodexSessionMaterialization, CreateCodexProviderSessionInput } from './turn/contracts.js';
import {
  createCodexSessionCollaborationControl,
  createCodexSessionEnvironmentPort,
  createCodexSessionGeneratedResourceAccess,
  createCodexSessionSteering,
} from './session/ports.js';
import { codexFailureWithoutExit } from './diagnostics.js';
import { shouldDiscardSessionAfterError } from './session/discard.js';
import { disposeCodexSessionMaterialization } from './session/turns.js';
import { failOpening } from './session/openingCleanup.js';
import {
  createCodexSessionWork, settleCodexSessionClose, startCodexReplacement, type CodexReplacement, type CodexSessionWork,
} from './session/sessionClose.js';
import { createCodexCallWaiters, waitForCodexCaller, type CodexCallWaiters } from './client/joinedCall.js';

export { createCodexSessionMaterialization } from './session/turns.js';

export async function createCodexProviderSession(
  input: CreateCodexProviderSessionInput,
): Promise<AgentProviderSession> {
  assertCodexSessionConfiguration(input.context.configuration);
  const settings = input.observations.settings;
  const owner = input.observations.owner;
  owner.reportThrough((reason) => input.onFailure?.(codexFailureWithoutExit(reason)));
  settings.configure(input.context.configuration);
  let activeTurnId: AgentTurnId | null = null;
  let activePreparation: AbortController | null = null;
  let activeOutput: ReturnType<typeof createCodexCloseableOutput> | null = null;
  /** A compaction, which runs a native turn of its own and holds the session until it ends. */
  let activeOperation: CodexSessionWork | null = null;
  let replacement: CodexReplacement | null = null;
  const lifecycle = createSessionMaterializationLifecycle({
    materialize: (materializeInput) =>
      input.materialize(materializeInput, settings.configuration()),
    providerConversationIdOf: (state) => state.threadId,
    // A reopen waits for the old process's exit alone; the rest of its stop goes on, owned, and the close joins it.
    disposeMaterialized: (state) => disposeCodexSessionMaterialization(state, input.stopProcess),
    assertReusable: () => undefined,
    onPublished: () => undefined,
    onStopped: () => undefined,
  });

  async function openOwned(): Promise<CodexSessionMaterialization> {
    try {
      return await lifecycle.ensureStarted(
        input.providerConversationId,
        input.context.signal,
        input.onProviderConversationCreated,
      );
    } catch (error) {
      return failOpening(error, () => lifecycle.dispose().then(() => input.joinSessionStops(input.context.sessionId, false)));
    }
  }
  input.context.signal?.throwIfAborted();
  const initial = await waitForCodexCaller(openOwned(), input.context.signal);
  const binding: AgentSessionBinding = createProviderSessionBinding({
    conversationId: initial.threadId,
  });

  const assertOpen = (): void => {
    if (owner.state() !== 'open') {
      throw new Error('Codex provider session is closed.');
    }
  };
  /** Every new process registers here before it starts, so a close can take it over or stop it. */
  const replace = (idle: CodexSessionMaterialization | null, callerSignal: AbortSignal | undefined) => {
    const entry = startCodexReplacement(lifecycle, binding.conversationId, idle, callerSignal, replacement);
    replacement = entry;
    void entry.reached.finally(() => { if (replacement === entry) replacement = null; }).catch(() => undefined);
    return entry.reached;
  };
  /** The close's own process on the thread, after whichever it had ended under its read or write. */
  const reopen = async (deadline: AbortSignal) => {
    const ended = lifecycle.current();
    if (ended) await lifecycle.stopIfCurrent(ended);
    return lifecycle.ensureStarted(binding.conversationId, deadline);
  };

  const releaseTurn = (turnId: AgentTurnId) => {
    if (activeTurnId !== turnId) return;
    activeTurnId = null;
    activePreparation = null;
    activeOutput = null;
  };

  const runTurn = async function* (
    turnInput: Parameters<AgentProviderSession['startTurn']>[0],
    preparationSignal: AbortSignal,
    waiters: CodexCallWaiters<'turn'>,
    dispatch: { admitted: boolean },
  ): AsyncGenerator<AgentProviderOutput> {
    let state: CodexSessionMaterialization | null = null;
    try {
      assertOpen();
      preparationSignal.throwIfAborted();
      // A waiting selection only an opening carries (a sandbox mode) opens the thread in a new process, as does a turn
      // after a discarded one. Codex keeps every accepted setting on its thread across processes, and the session keeps
      // the found values, so the old process, idle between turns, goes without a restore; the new opening carries the
      // selection and its answer settles it.
      const idleState = lifecycle.current();
      state = idleState && !settings.needsOpening()
        ? await lifecycle.ensureStarted(binding.conversationId, preparationSignal)
        : await waitForCodexCaller(replace(idleState, turnInput.signal), preparationSignal);
      preparationSignal.throwIfAborted();
      state.environment.assertCurrent(preparationSignal);
      yield* state.turns.runTurn({
        ...input.context,
        configuration: settings.configuration(),
        ...turnInput,
        providerConversationId: binding.conversationId,
      }, preparationSignal, waiters, () => { dispatch.admitted = true; });
    } catch (error) {
      const verification = input.observations.verification;
      if (verification && dispatch.admitted && state?.client.processEnded()) verification.invalidate();
      if (owner.state() === 'open' && state && shouldDiscardSessionAfterError(error)) {
        try {
          await lifecycle.stopIfCurrent(state);
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            'Codex native runtime failed and could not be cleaned up.',
          );
        }
      }
      // A replacement can fail before the turn coordinator runs. Preserve cleanup retries and
      // distinguish all verified failures before admission from an uncertain native start.
      if (verification && !dispatch.admitted && !(error instanceof AgentProviderSessionCleanupError)) {
        // Agent Host follows the cause for the SDK's classification. Never forward a
        // native rejection or application exception attached to the original error.
        const cause = !preparationSignal.aborted && error instanceof CodexUnsupportedError
          ? new CodexUnsupportedError(error.agentError.code, error.agentError.message)
          : new Error('codex_turn_admission_failed');
        throw new ProviderTurnNotStartedError(preparationSignal.aborted ? 'canceled' : 'failed', { cause });
      }
      throw error;
    } finally {
      releaseTurn(turnInput.turnId);
    }
  };

  const session: AgentProviderSession = {
    binding,
    startTurn(turnInput) {
      assertOpen();
      turnInput.signal?.throwIfAborted();
      if (activeTurnId !== null) throw new Error('Codex provider session already has an active turn.');
      if (activeOperation !== null) throw new Error('Codex provider session is running an operation.');
      activeTurnId = turnInput.turnId;
      const preparation = new AbortController();
      activePreparation = preparation;
      const reader = new AbortController();
      const readerSignal = turnInput.signal ? AbortSignal.any([reader.signal, turnInput.signal]) : reader.signal;
      const preparationSignal = AbortSignal.any([preparation.signal, readerSignal]);
      const waiters = createCodexCallWaiters('turn');
      const dispatch = { admitted: false };
      const source = runTurn({ ...turnInput, signal: readerSignal }, preparationSignal, waiters, dispatch);
      activeOutput = createCodexCloseableOutput(source, waiters, readerSignal, () => reader.abort(), () => dispatch.admitted, () => releaseTurn(turnInput.turnId));
      return Object.freeze({
        turnId: turnInput.turnId,
        outputs: activeOutput.outputs,
        async resolveRequest(requestInput: import('@agen-ai/agent-runtime').AgentProviderResolveRequestInput) {
          assertOpen();
          const state = lifecycle.current();
          if (activeTurnId !== turnInput.turnId || !state) throw new Error('codex_request_context_missing');
          if (!input.observations.verification) state.environment.assertCurrent(requestInput.signal);
          return state.turns.resolveRequest({ ...input.context, configuration: settings.configuration(),
            ...requestInput, providerConversationId: binding.conversationId });
        },
      });
    },
    interruption: {
      kind: 'supported',
      async interruptTurn(interruptInput) {
        assertOpen();
        interruptInput.signal?.throwIfAborted();
        const cancelPreparation = () => {
          activePreparation?.abort(new ProviderTurnNotStartedError('canceled'));
          replacement?.cancel();
        };
        const state = lifecycle.current();
        if (!state) {
          cancelPreparation();
          return { status: 'canceled' };
        }
        return state.turns.interruptTurn(
          {
            ...input.context,
            ...interruptInput,
            providerConversationId: binding.conversationId,
          },
          async () => {
            if (state) await lifecycle.stopIfCurrent(state);
          },
          cancelPreparation,
        );
      },
    },
    steering: createCodexSessionSteering(lifecycle, assertOpen, () => activeTurnId, input.context, binding),
    configuration: {
      kind: 'selectable',
      listConfiguration(listInput) {
        assertOpen();
        listInput?.signal?.throwIfAborted();
        return createCodexConfigurationCatalog({ effective: input.effectiveSettings(), configuration: settings.configuration() });
      },
      async applyConfigurationSelection(
        configurationInput: AgentProviderApplyConfigurationSelectionInput,
      ) {
        assertOpen();
        if (activeTurnId !== null) throw new Error('Codex configuration cannot change while a turn is active or waiting.');
        // A selection is Codex's to accept: the next request carrying it decides, and nothing acts on it before.
        configurationInput.signal?.throwIfAborted();
        settings.select(applyCodexConfigurationSelection(settings.configuration(), configurationInput.selection, input.effectiveSettings()));
        callCodexApplication(() => configurationInput.onProviderExecutionStarted?.());
        return { status: 'completed' };
      },
    },
    operations: {
      kind: 'supported',
      listOperations(listInput) {
        assertOpen();
        listInput?.signal?.throwIfAborted();
        return CODEX_OPERATION_CATALOG;
      },
      async invokeOperation(operationInput: AgentProviderInvokeOperationInput) {
        assertOpen();
        if (activeTurnId !== null || activeOperation !== null) throw new Error('Codex session operations require an idle session.');
        // An invocation outside the catalog is refused before any process, and any setting a resume carries, is touched.
        assertCodexOperationInvocation(operationInput.invocation);
        operationInput.signal?.throwIfAborted();
        const waiters = createCodexCallWaiters('compaction');
        const work = createCodexSessionWork();
        const leave = waiters.join(operationInput.signal);
        return waitForCodexCaller(run(), operationInput.signal, () => ({
          invocationId: operationInput.invocation.invocationId,
          status: work.admitted() ? 'accepted' : 'canceled',
        }), leave);

        async function run() {
          activeOperation = work;
          try {
            const idle = lifecycle.current();
            const state = idle
              ? await lifecycle.ensureStarted(binding.conversationId, operationInput.signal)
              : await waitForCodexCaller(replace(null, operationInput.signal), operationInput.signal);
            // A close that began while the process was reached abandons the operation before anything is written.
            assertOpen();
            return await invokeCodexSessionOperation({
              state,
              requestTimeoutMs: input.requestTimeoutMs,
              invocation: operationInput.invocation,
              observationTurnId: operationInput.observationTurnId,
              sessionStopped: owner.stopped,
              ...(operationInput.signal === undefined ? {} : { signal: operationInput.signal }),
              ...(operationInput.onProviderExecutionStarted === undefined
                ? {}
                : { onProviderExecutionStarted: operationInput.onProviderExecutionStarted }),
              ...(operationInput.onOutput === undefined ? {} : { onOutput: operationInput.onOutput }),
              waiters,
              onAdmitted: () => work.admit(state.client, state.threadId),
              onReceipt: work.receipt,
              now: input.now,
            });
          } finally {
            // The session stays the operation's until Codex ends its native turn, however the application took the output.
            const release = () => { if (activeOperation === work) activeOperation = null; };
            if (work.idle()) release();
            else void work.ended().catch(() => undefined).finally(release);
          }
        }
      },
    },
    managedContent: input.managedContent === undefined ? { kind: 'unsupported' } : {
      kind: 'supported',
      listManagedContent(listInput) {
        assertOpen();
        listInput?.signal?.throwIfAborted();
        return input.managedContent!;
      },
    },
    environment: createCodexSessionEnvironmentPort(lifecycle, assertOpen),
    collaboration: createCodexSessionCollaborationControl(input, assertOpen),
    generatedResources: createCodexSessionGeneratedResourceAccess(input, assertOpen),
    close(closeInput) {
      if (owner.state() === 'open') closeInput?.signal?.throwIfAborted();
      // The close is registered before the owner begins its settle, which may open a process of its own at once: while
      // the instance disposes, the registration is what admits that process.
      const registered = Promise.withResolvers<void>();
      input.joinClose?.(input.context.sessionId, registered.promise);
      // The owner enters closing, with its deadline, before anything below runs: a close re-entered from it joins this one.
      const closing = owner.close(input.requestTimeoutMs, (deadline) => {
        const settled = settleCodexSessionClose({ current: lifecycle.current(), replacement, work: activeOperation, settings, owner, deadline, reopen });
        activePreparation?.abort(new ProviderTurnNotStartedError('canceled'));
        return settled;
      }, async () => {
        // The reader takes every frame Codex sent while Codex still runs; a turn then waiting on an answer to its own
        // request ends only once its process is gone, which the disposal waits for.
        const draining = activeOutput?.drain();
        const taken = lifecycle.current()?.client.untilUnreadTaken().then(() => new Promise((resolve) => setImmediate(resolve)));
        if (draining) await Promise.race(taken ? [draining, taken] : [draining]);
        await lifecycle.dispose();
        await input.joinSessionStops(input.context.sessionId);
        await draining;
        activeTurnId = null;
      }, closeInput?.signal);
      void owner.finished().then(registered.resolve);
      return closing;
    },
  };

  return Object.freeze(session);
}
