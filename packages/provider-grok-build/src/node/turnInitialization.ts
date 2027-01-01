// ------------------------------------------------------------------------------------------------
//                turnInitialization.ts - Pre-prompt routing, baseline, and single submission
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue } from '@agen-ai/acp-transport';
import type { AgentTurnId } from '@agen-ai/agent-protocol';

import type { ProviderRunTurnContext } from "@agen-ai/provider-kit";

import { ControlError, createBoundedAsyncQueue } from "@agen-ai/provider-kit";
import { createGrokBuildPromptControl, failGrokBuildPrompt } from './controls/prompt.js';
import { GROK_BUILD_TURN_QUEUE_LIMITS, GROK_BUILD_TURN_REQUEST_DEADLINE_MS } from "./constants.js";
import { isGrokBuildPromptEnd } from './mapper.js';
import { createGrokBuildTurnMappingState } from "./mapperTypes.js";
import type { GrokBuildTurnMappingContext } from "./mapperTypes.js";
import type { GrokBuildSessionMaterializationRuntime } from "./sessionContracts.js";
import {
  GrokBuildInitialTurnError,
  GrokBuildTurnExecutionError,
  grokBuildRemoteFailure,
  grokBuildTurnFailure,
} from "./turnErrors.js";
import {
  closeGrokBuildTurnRequests,
  restoreGrokBuildTurnMode,
  enterGrokBuildTurnPlanMode,
  assertGrokBuildTurnMode,
  type GrokBuildPromptSettlement,
  type GrokBuildRetainedTurnContext,
} from "./turnContext.js";
import type { GrokBuildTurnQueueEvent } from "./turnEvents.js";
import type { GrokBuildTurnPublication } from './turnPublication.js';
import { grokBuildRetainedBytes, type GrokBuildNativeRequest } from './nativeRequests.js';
import type { GrokBuildTurnNotification, GrokBuildTurnRoute } from "./turnRouter.js";
import { mapGrokBuildTurnInput, validateGrokBuildTurnInput } from './turnInput.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface RunGrokBuildTurnDependencies {
  readonly runtime: GrokBuildSessionMaterializationRuntime;
  readonly state: GrokBuildProviderTurnState;
  readonly now: () => Date;
  readonly cancelGraceMs: number;
  readonly publication: GrokBuildTurnPublication;
  readonly readConfiguration: () => import('@agen-ai/agent-protocol').AgentConfigurationCatalog;
  readonly onPreparationSettled: (result: Promise<void>) => void;
}

export interface GrokBuildProviderTurnState {
  retainedTurn: GrokBuildRetainedTurnContext | null;
  materializationRevision: number | null;
}

// ------------------------------------------------------------------------------------------------
//                Prompt And Route Construction
// ------------------------------------------------------------------------------------------------

function isManualCompactionPrompt(prompt: string): boolean {
  return /^\/compact(?:\s|$)/u.test(prompt.trimStart());
}

function providerTurnId(turnId: AgentTurnId): string {
  return `agenai-turn-${turnId}`;
}

function queuedBytes(event: GrokBuildTurnQueueEvent): number {
  if (event.kind === 'notification') return grokBuildRetainedBytes(event.notification.params);
  return event.kind === 'request' ? event.request.retainedBytes : 1;
}

/** A full queue fails it: the turn ends with its usage uncertain and Grok's requests get its cancel. */
function createTurnRoute(retained: GrokBuildRetainedTurnContext): GrokBuildTurnRoute {
  const { queue, mappingContext } = retained;
  return Object.freeze<GrokBuildTurnRoute>({
    turnId: mappingContext.providerTurnId,
    acceptsRequests: true,
    onNotification(notification: GrokBuildTurnNotification) {
      if (isGrokBuildPromptEnd(notification, mappingContext)) closeGrokBuildTurnRequests(retained);
      try {
        queue.push({ kind: "notification", notification });
      } catch {
        // The turn reads the queue's overflow; the ACP connection stays open for Grok's cancels.
      }
    },
    onRequest(request: GrokBuildNativeRequest) {
      const requests = retained.nativeRequests;
      if (!requests) {
        request.cancel();
        return;
      }
      requests.add(request);
      void request.written.then(() => requests.delete(request));
      try {
        queue.push({ kind: "request", request });
      } catch {
        request.cancel();
      }
    },
    onIdleGap(gap) {
      try {
        queue.push({ kind: 'idle_gap', gap });
      } catch {
        // Only a closed or failed queue refuses it, and that turn's usage is already uncertain.
      }
    },
  });
}

function watchSessionFailure(retained: GrokBuildRetainedTurnContext): void {
  retained.runtimeAccess.routeFailure((error) => {
    closeGrokBuildTurnRequests(retained);
    retained.queue.push({ kind: "session_failed", error });
  });
}

// ------------------------------------------------------------------------------------------------
//                Registered Baseline And Single Prompt
// ------------------------------------------------------------------------------------------------

export async function createInitialGrokBuildTurn(input: {
  readonly command: ProviderRunTurnContext;
  readonly dependencies: RunGrokBuildTurnDependencies;
}): Promise<GrokBuildRetainedTurnContext> {
  if (input.dependencies.state.retainedTurn) {
    throw new GrokBuildTurnExecutionError("grok_build_retained_turn_conflict");
  }
  input.command.signal?.throwIfAborted();
  validateGrokBuildTurnInput(input.command);
  const hasReferences = input.command.parts.some((part) => part.type === 'content_reference');
  const selected = hasReferences ? input.dependencies.runtime.current() : null;
  if (hasReferences && !selected) throw new GrokBuildTurnExecutionError('grok_build_environment_session_unavailable');
  const selectedInput = selected ? await mapGrokBuildTurnInput(input.command, selected.environment, selected.attestation) : null;
  const queue = createBoundedAsyncQueue<GrokBuildTurnQueueEvent>({ ...GROK_BUILD_TURN_QUEUE_LIMITS, measureBytes: queuedBytes });
  const turnIdentity = providerTurnId(input.command.turnId);
  const lease = await input.dependencies.runtime.prepareTurn(
    input.command,
    input.command.providerConversationId,
    selected?.environment,
  );
  let mapped: Awaited<ReturnType<typeof mapGrokBuildTurnInput>>;
  try { mapped = selectedInput ?? await mapGrokBuildTurnInput(input.command, lease.environment, lease.attestation); }
  catch (error) { await lease.complete(); queue.close(); throw error; }
  const prompt = mapped.text;
  const mappingContext: GrokBuildTurnMappingContext = Object.freeze({
    sessionId: input.command.sessionId,
    turnId: input.command.turnId,
    providerThreadId: lease.providerThreadId,
    materializationRevision: lease.materializationRevision,
    providerTurnId: turnIdentity,
    manualCompactionRequested: isManualCompactionPrompt(prompt),
    workspaceRoot: lease.workspaceRoot,
    ...(input.command.deadlineAt
      ? { expiresAt: input.command.deadlineAt }
      : {}),
  });
  const cancelController = new AbortController();
  const promptDeferred = Promise.withResolvers<GrokBuildPromptSettlement>();
  let promptSettled = false;
  const retained: GrokBuildRetainedTurnContext = {
    mappingContext,
    mappingState: createGrokBuildTurnMappingState(lease.contextUsage, lease.tokenUsage, lease.observations),
    runtimeAccess: lease,
    queue,
    promptSettlement: promptDeferred.promise,
    cancelController,
    nativeRequests: new Set(),
    promptSubmitted: false,
    status: "initializing",
  };
  input.dependencies.state.retainedTurn = retained;

  const settlePrompt = (
    settlement: GrokBuildPromptSettlement,
    event: GrokBuildTurnQueueEvent,
  ) => {
    if (promptSettled) return;
    promptSettled = true;
    retained.promptResponseObserved = settlement.kind !== 'failed';
    closeGrokBuildTurnRequests(retained);
    try {
      queue.push(event);
    } finally {
      promptDeferred.resolve(settlement);
    }
  };

  let promptRequest: Promise<AcpJsonValue>;
  try {
    watchSessionFailure(retained);
    if (cancelController.signal.aborted) {
      const error = new GrokBuildTurnExecutionError("grok_build_turn_canceled");
      settlePrompt({ kind: "failed", error }, { kind: "prompt_failed", error });
      return retained;
    }
    input.command.signal?.throwIfAborted();
    if (lease.control && input.command.interactionMode !== 'default') throw new ControlError('unsupported', 'send');
    if (input.command.interactionMode === 'plan') await enterGrokBuildTurnPlanMode(retained, input.command.signal);
    cancelController.signal.throwIfAborted();
    await lease.activate(createTurnRoute(retained));
    await mapped.revalidate();
    if (!lease.control) retained.branchBefore = await lease.readBranchPosition?.(
      input.command.signal ? AbortSignal.any([input.command.signal, cancelController.signal]) : cancelController.signal,
    );
    input.command.signal?.throwIfAborted();
    cancelController.signal.throwIfAborted();
    lease.environment.assertCurrent(input.command.signal);
    const params = {
      sessionId: lease.providerThreadId,
      prompt: [...mapped.prompt],
      _meta: { promptId: turnIdentity, requestId: turnIdentity },
    };
    const controlled = lease.control && createGrokBuildPromptControl(lease.control, input.command, lease, params,
      input.command.signal ? AbortSignal.any([input.command.signal, cancelController.signal]) : cancelController.signal);
    if (controlled) {
      Object.freeze(params._meta);
      Object.freeze(params.prompt);
      Object.freeze(params);
      await controlled.prepare();
    }
    promptRequest = lease.prompt(
      params,
      {
        timeoutMs: GROK_BUILD_TURN_REQUEST_DEADLINE_MS,
        ...(controlled && { onRequestDispatch: controlled.onRequestDispatch }),
        onBeforeWrite: (context) => {
          input.command.signal?.throwIfAborted();
          cancelController.signal.throwIfAborted();
          assertGrokBuildTurnMode(retained);
          if (controlled) controlled.beforeWrite(context);
          else input.command.onProviderExecutionStarted?.();
          retained.promptSubmitted = true;
        },
        onResponseReceived: (response) => {
          if (controlled && !controlled.received(response)) {
            const failure = grokBuildTurnFailure('grok_build_prompt_response_mismatch');
            settlePrompt({ kind: 'rejected', failure }, { kind: 'prompt_rejected', failure });
            return;
          }
          if (response.kind === 'error') {
            const failure = grokBuildRemoteFailure(response.error);
            settlePrompt({ kind: 'rejected', failure }, { kind: 'prompt_rejected', failure });
          } else {
            settlePrompt({ kind: 'completed', response: response.result }, {
              kind: 'prompt_completed', response: response.result,
            });
          }
        },
        ...(input.command.deadlineAt
          ? { deadlineAt: new Date(input.command.deadlineAt) }
          : {}),
      },
    );
  } catch (error) {
    failGrokBuildPrompt(lease.control, error);
    if (retained.promptSubmitted) {
      const failure = error instanceof Error ? error : new GrokBuildTurnExecutionError('grok_build_prompt_failed');
      settlePrompt({ kind: 'failed', error: failure }, { kind: 'prompt_failed', error: failure });
      retained.status = 'active';
      return retained;
    }
    if (retained.cancellationAttempt || cancelController.signal.aborted) {
      const canceled = new GrokBuildTurnExecutionError(
        "grok_build_turn_canceled",
      );
      settlePrompt(
        { kind: "failed", error: canceled },
        { kind: "prompt_failed", error: canceled },
      );
      return retained;
    }
    if (input.dependencies.state.retainedTurn === retained) {
      input.dependencies.state.retainedTurn = null;
    }
    promptDeferred.resolve({
      kind: "failed",
      error:
        error instanceof Error
          ? error
          : new GrokBuildTurnExecutionError(
              "grok_build_turn_execution_failed",
            ),
    });
    try {
      const reusable = await restoreGrokBuildTurnMode(retained).catch(() => false);
      await lease.complete();
      if (!reusable) await input.dependencies.runtime.stop();
    } finally { queue.close(); }
    if (input.command.parts.some((part) => part.type === 'content_reference')) throw error;
    throw new GrokBuildInitialTurnError(mappingContext, error);
  }

  retained.status = "active";
  void promptRequest
    .then(
      (response) =>
        settlePrompt(Object.freeze({ kind: "completed" as const, response }), {
          kind: "prompt_completed",
          response,
        }),
      (value) => {
        if (!promptSettled) failGrokBuildPrompt(lease.control, value);
        const error =
          value instanceof Error
            ? value
            : new GrokBuildTurnExecutionError("grok_build_prompt_failed");
        settlePrompt(Object.freeze({ kind: "failed" as const, error }), {
          kind: "prompt_failed",
          error,
        });
      },
    )
    .catch(() => undefined);
  return retained;
}
