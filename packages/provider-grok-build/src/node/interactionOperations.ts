// ------------------------------------------------------------------------------------------------
//                interactionOperations.ts - Grok Build session operations (context compaction)
// ------------------------------------------------------------------------------------------------

import { cancelGrokBuildPrompt } from './turnTeardown.js';
import { createGrokBuildTurnPublication } from './turnPublication.js';
import {
  type AgentOperationInvocation,
  type AgentOperationResult,
  type AgentTurnId,
} from '@agen-ai/agent-protocol';
import type {
  AgentProviderExecutionStartedObserver,
  AgentProviderOutputObserver,
  AgentProviderSessionContext,
} from '@agen-ai/agent-runtime';

import { GROK_BUILD_COMPACTION_BACKLOG_LIMITS, GROK_BUILD_TURN_REQUEST_DEADLINE_MS } from './constants.js';
import { mapGrokBuildTurnNotification } from './mapper.js';
import {
  createGrokBuildTurnMappingState,
  type GrokBuildTurnMappingContext,
} from './mapperTypes.js';
import type { GrokBuildSessionMaterializationRuntime } from './sessionContracts.js';
import { grokBuildRetainedBytes, type GrokBuildNativeRequest } from './nativeRequests.js';
import type { GrokBuildTurnNotification, GrokBuildTurnRoute } from './turnRouter.js';
import {
  createAbortWait, GrokBuildInteractionOperationError, isNativeUsageFailure, operationResult,
  nativeCompactionReceipt, settlePrompt, validateInvocation, validatePromptResponse, withinCancellationGrace, type PromptSettlement,
} from './compactionControl.js';
import { grokBuildUsageCheckpoint } from './usageOutput.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface InvokeGrokBuildSessionOperationInput {
  readonly context: AgentProviderSessionContext;
  readonly providerThreadId: string;
  readonly runtime: GrokBuildSessionMaterializationRuntime;
  readonly invocation: AgentOperationInvocation;
  readonly observationTurnId: AgentTurnId;
  readonly signal?: AbortSignal;
  readonly onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
  readonly onOutput?: AgentProviderOutputObserver;
  readonly now: () => Date;
  readonly cancelGraceMs: number;
}

// ------------------------------------------------------------------------------------------------
//                Invocation
// ------------------------------------------------------------------------------------------------

export async function invokeGrokBuildSessionOperation(
  input: InvokeGrokBuildSessionOperationInput,
): Promise<AgentOperationResult> {
  validateInvocation(input.invocation);
  input.signal?.throwIfAborted();

  const command: AgentProviderSessionContext = {
    sessionId: input.context.sessionId,
    workingDirectory: input.context.workingDirectory,
    configuration: input.context.configuration,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  };
  const reservation = await input.runtime.prepareTurn(
    command,
    input.providerThreadId,
  );
  if (reservation.providerThreadId !== input.providerThreadId) {
    await reservation.complete();
    throw new GrokBuildInteractionOperationError(
      'grok_build_compaction_session_drift',
    );
  }
  const turnId = input.observationTurnId;
  const mappingContext: GrokBuildTurnMappingContext = Object.freeze({
    sessionId: input.context.sessionId,
    turnId,
    providerThreadId: reservation.providerThreadId,
    materializationRevision: reservation.materializationRevision,
    providerTurnId: `agenai-operation-${turnId}`,
    manualCompactionRequested: true,
    workspaceRoot: reservation.workspaceRoot,
  });
  const mappingState = createGrokBuildTurnMappingState(
    reservation.contextUsage,
    reservation.tokenUsage,
  );
  const publication = createGrokBuildTurnPublication();
  const { emit, close } = publication.observe(input.onOutput);
  const checkpoint = async (reason: 'not_reported' | 'observation_interrupted' | 'native_result_incomplete') => {
    for (const output of grokBuildUsageCheckpoint({ context: mappingContext, state: mappingState,
      occurredAt: input.now().toISOString(), reason })) {
      await emit(output);
    }
  };
  const finish = async (receipt: ReturnType<typeof validatePromptResponse>) => {
    await checkpoint(receipt.status === 'completed' ? 'not_reported'
      : receipt.status === 'canceled' ? 'observation_interrupted' : 'native_result_incomplete');
    await close(receipt.status === 'canceled' ? 'canceled' : 'failed');
    return operationResult(input.invocation, receipt);
  };
  const nativeReceipt = async (settlement: PromptSettlement | null) => {
    await reservation.drainOnExit();
    await notificationTail;
    await failOnBacklogOverflow();
    return nativeCompactionReceipt(settlement, mappingState.compactionOrdinal > 0);
  };
  let providerExecutionStarted = false;
  let retireMaterialization = false;
  let notificationTail = Promise.resolve();
  let lifecycleError: Error | undefined;
  const checkpointNativeFailure = async (reason: 'observation_interrupted' | 'native_result_incomplete') => {
    if (!providerExecutionStarted) return;
    // Accepted notifications precede the gap. A rejected mapping or output callback stays an error.
    notificationTail = notificationTail.then(async () => {
      // A cancellation timeout can race a failure rejected before it reached the notification route.
      if (lifecycleError && !isNativeUsageFailure(lifecycleError)) return;
      await checkpoint(reason);
    });
    await notificationTail;
  };
  const lifecycleFailure = Promise.withResolvers<
    Readonly<{ kind: 'lifecycle_failure'; error: Error }>
  >();
  reservation.routeFailure((error) => {
    lifecycleError ??= error;
    lifecycleFailure.resolve({ kind: 'lifecycle_failure', error });
  });
  const abortWait = createAbortWait(input.signal);
  const backlog = { items: 0, bytes: 0, overflowed: false };
  const backlogOverflow = Promise.withResolvers<Readonly<{ kind: 'backlog_overflow' }>>();
  /** Notifications a slow output callback could not take in time are lost, so the usage they carried is unknown. */
  const failOnBacklogOverflow = async () => {
    if (!backlog.overflowed) return;
    await notificationTail;
    await checkpoint('observation_interrupted');
    throw new GrokBuildInteractionOperationError('grok_build_compaction_output_backlog_exceeded');
  };

  const route: GrokBuildTurnRoute = Object.freeze({
    turnId,
    acceptsRequests: false,
    onNotification(notification: GrokBuildTurnNotification) {
      if (!providerExecutionStarted || backlog.overflowed) return;
      const bytes = grokBuildRetainedBytes(notification.params);
      if (backlog.items >= GROK_BUILD_COMPACTION_BACKLOG_LIMITS.maximumItems
        || backlog.bytes + bytes > GROK_BUILD_COMPACTION_BACKLOG_LIMITS.maximumBytes) {
        backlog.overflowed = true;
        backlogOverflow.resolve({ kind: 'backlog_overflow' });
        return;
      }
      backlog.items += 1;
      backlog.bytes += bytes;
      const settlement = notificationTail.then(async () => {
        try {
          const mapped = mapGrokBuildTurnNotification({
            notification,
            context: mappingContext,
            state: mappingState,
            occurredAt: input.now().toISOString(),
          });
          for (const output of mapped.events) await emit(output);
        } finally {
          backlog.items -= 1;
          backlog.bytes -= bytes;
        }
      });
      notificationTail = settlement;
      void settlement.catch(() => undefined);
    },
    onRequest(request: GrokBuildNativeRequest) {
      request.cancel();
    },
  });

  try {
    await reservation.activate(route);
    input.signal?.throwIfAborted();
    const queuedPrompt = new AbortController();
    const prompt = settlePrompt(reservation.prompt(
      {
        sessionId: reservation.providerThreadId,
        prompt: [{ type: 'text', text: '/compact' }],
        _meta: { promptId: mappingContext.providerTurnId, requestId: mappingContext.providerTurnId },
      },
      {
        timeoutMs: GROK_BUILD_TURN_REQUEST_DEADLINE_MS,
        signal: queuedPrompt.signal,
        onBeforeWrite: () => {
          input.signal?.throwIfAborted();
          input.onProviderExecutionStarted?.();
          providerExecutionStarted = true;
        },
      },
    ));
    const first = await Promise.race([
      prompt,
      lifecycleFailure.promise,
      abortWait.promise,
      backlogOverflow.promise,
    ]);

    if (!providerExecutionStarted && input.signal?.aborted) {
      queuedPrompt.abort();
      input.signal.throwIfAborted();
    }
    if (first.kind === 'backlog_overflow') await failOnBacklogOverflow();
    if (first.kind === 'fulfilled' || first.kind === 'rejected') {
      const receipt = await nativeReceipt(first);
      if (receipt) return await finish(receipt);
    }
    if (first.kind === 'lifecycle_failure' || first.kind === 'rejected') {
      if (isNativeUsageFailure(first.error)) await checkpointNativeFailure('native_result_incomplete');
      throw first.error;
    }
    const cancellation = cancelGrokBuildPrompt({ client: reservation.client,
      sessionId: reservation.providerThreadId, afterDispatch() {}, cancelActiveOperations: reservation.cancelActiveOperations,
    }).then(() => true, () => false);
    const canceledSettlement = await withinCancellationGrace(
      prompt,
      input.cancelGraceMs,
    );
    const receipt = await nativeReceipt(canceledSettlement);
    if (receipt) {
      const dispatched = await withinCancellationGrace(cancellation, input.cancelGraceMs);
      if (dispatched === null) void reservation.reportFailure('grok_build_compaction_cancel_timeout');
      retireMaterialization = dispatched !== true;
      return await finish(receipt);
    }
    if (canceledSettlement === null) void reservation.reportFailure('grok_build_compaction_cancel_timeout');
    if (canceledSettlement === null || (canceledSettlement.kind === 'rejected' && isNativeUsageFailure(canceledSettlement.error))) {
      await checkpointNativeFailure('observation_interrupted');
    }
    throw new GrokBuildInteractionOperationError(
      'grok_build_compaction_cancellation_unconfirmed',
    );
  } catch (error) {
    retireMaterialization = providerExecutionStarted;
    await notificationTail.catch(() => undefined);
    await close();
    throw error;
  } finally {
    abortWait.dispose();
    try {
      await reservation.complete();
    } finally {
      if (retireMaterialization) await input.runtime.stop();
    }
  }
}
