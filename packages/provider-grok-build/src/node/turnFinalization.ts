// ------------------------------------------------------------------------------------------------
//                turnFinalization.ts - Authoritative Grok prompt settlement and late-update drain
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { mapGrokBuildTurnNotification } from './mapper.js';
import { grokBuildUsageCheckpoint } from './usageOutput.js';
import {
  cancelGrokBuildTurnEvents,
  completeGrokBuildTurn,
  failGrokBuildTurn,
  validateGrokBuildPromptResponse,
} from './mapperLifecycle.js';
import { restoreGrokBuildTurnMode, type GrokBuildRetainedTurnContext } from './turnContext.js';
import { GrokBuildTurnExecutionError } from './turnErrors.js';
import { grokBuildBranchAnchor } from './sessionBranch.js';
import type { GrokBuildTurnQueueEvent } from './turnEvents.js';
import { grokBuildIgnoredResponseWarning } from './unmatchedResponses.js';
import { createGrokBuildRuntimeEvent, grokBuildProviderRefs } from './mapperEvent.js';

type GrokBuildAuthoritativePromptEvent = Extract<GrokBuildTurnQueueEvent, {
  kind: 'prompt_completed' | 'prompt_rejected';
}>;

export async function* finalizeGrokBuildTurnSettlement(input: {
  readonly retained: GrokBuildRetainedTurnContext;
  readonly event?: GrokBuildAuthoritativePromptEvent;
  readonly now: () => Date;
  readonly stopSession: (reason: 'failed' | 'canceled' | 'session_failed' | 'mode_unobserved') => Promise<void>;
}): AsyncIterable<AgentProviderOutput> {
  const { retained } = input;
  const context = retained.mappingContext;
  const state = retained.mappingState;
  const checkpoint = (reason: 'not_reported' | 'native_result_incomplete' | 'observation_interrupted') =>
    grokBuildUsageCheckpoint({ context, state, occurredAt: input.now().toISOString(), reason });
  const mapNotification = (event: Extract<GrokBuildTurnQueueEvent, { kind: 'notification' }>) =>
    mapGrokBuildTurnNotification({
      notification: event.notification, context, state, occurredAt: input.now().toISOString(),
    }).events;

  let event = input.event;
  while (!event) {
    const queued = retained.queue.poll();
    if (!queued) throw new GrokBuildTurnExecutionError('grok_build_prompt_settlement_missing');
    if (queued.kind === 'notification') yield* mapNotification(queued);
    else if (queued.kind === 'request') queued.request.cancel();
    else if (queued.kind === 'prompt_completed' || queued.kind === 'prompt_rejected') event = queued;
    else if (queued.kind === 'session_failed' || queued.kind === 'prompt_failed') throw queued.error;
  }

  // Counted while the client is open: stopping the session below clears its diagnostics.
  const ignoredResponses = retained.runtimeAccess.takeIgnoredResponses();
  const response = event.kind === 'prompt_completed'
    ? validateGrokBuildPromptResponse({ value: event.response, context, state })
    : null;
  let sessionFailedAfterResponse = false;
  /** A request arriving while the turn ends, typically a subagent's, gets Grok's own cancel. */
  function* drainNotifications(): Iterable<AgentProviderOutput> {
    let late = retained.queue.poll();
    while (late) {
      if (late.kind === 'session_failed') sessionFailedAfterResponse = true;
      else if (late.kind === 'notification') yield* mapNotification(late);
      else if (late.kind === 'request') late.request.cancel();
      late = retained.queue.poll();
    }
  }

  await new Promise<void>((resolve) => setImmediate(resolve));
  await retained.runtimeAccess.drainOnExit();
  yield* drainNotifications();
  let cleanupFailed = false;
  const clean = async (operation: () => Promise<void>) => {
    try { await operation(); } catch { cleanupFailed = true; }
  };
  if (response?.stopReason === 'cancelled') await clean(retained.runtimeAccess.cancelActiveOperations);
  let restoreFailed = false;
  const modeReconciled = !sessionFailedAfterResponse && await restoreGrokBuildTurnMode(retained).catch(() => {
    restoreFailed = true;
    return false;
  });
  // Grok commits its assistant message on normal completion and length salvage.
  const committed = response?.stopReason === 'end_turn' || response?.stopReason === 'max_tokens';
  const historyAnchor = retained.branchBefore && !sessionFailedAfterResponse && committed
    ? grokBuildBranchAnchor({
        before: retained.branchBefore,
        after: await retained.runtimeAccess.readBranchPosition?.(retained.cancelController.signal),
        providerThreadId: context.providerThreadId,
        turnId: context.turnId,
      }) : undefined;
  await clean(retained.runtimeAccess.complete);
  yield* drainNotifications();
  yield* grokBuildIgnoredResponseWarning({ context, occurredAt: input.now().toISOString(), count: ignoredResponses });

  const stopReason = event.kind === 'prompt_rejected' ? 'failed'
    : sessionFailedAfterResponse || cleanupFailed ? 'session_failed'
    : response?.stopReason === 'cancelled' ? 'canceled'
    : !modeReconciled ? 'mode_unobserved' : undefined;
  if (stopReason !== undefined) await clean(() => input.stopSession(stopReason));
  if (restoreFailed || cleanupFailed) {
    yield createGrokBuildRuntimeEvent(context, input.now().toISOString(), null, {
      type: 'runtime.warning', providerRefs: grokBuildProviderRefs(context),
      payload: restoreFailed
        ? { code: 'grok_build_turn_mode_restore_failed', message: 'Grok Build did not restore the prior mode. The native session was retired from use.' }
        : { code: 'grok_build_turn_cleanup_failed', message: 'Grok Build reported a cleanup failure. The affected native session will not be reused.' },
    });
  }

  if (event.kind === 'prompt_rejected') {
    yield* checkpoint('native_result_incomplete');
    yield* failGrokBuildTurn({
      context, state, occurredAt: input.now().toISOString(),
      reasonCode: event.failure.code, failure: event.failure,
    });
    return;
  }

  const reconciled = validateGrokBuildPromptResponse({ value: event.response, context, state });
  yield* checkpoint(reconciled.stopReason === 'cancelled' ? 'observation_interrupted'
    : reconciled.stopReason === 'unknown' ? 'native_result_incomplete' : 'not_reported');
  yield* reconciled.stopReason === 'cancelled'
    ? cancelGrokBuildTurnEvents({
        context, state, occurredAt: input.now().toISOString(), reason: 'grok_build_turn_canceled',
      })
    : completeGrokBuildTurn({
        context, state, occurredAt: input.now().toISOString(), stopReason: reconciled.stopReason, historyAnchor,
      });
}
