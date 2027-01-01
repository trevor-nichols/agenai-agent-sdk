// ------------------------------------------------------------------------------------------------
//                turnRunner.ts - Single-submit ACP prompt, native requests and retained continuation
// ------------------------------------------------------------------------------------------------

import {
  AgentProviderContractError,
  createAgentLifecycleOutput,
  type AgentProviderOutput,
} from "@agen-ai/agent-runtime";
import { ProviderTurnUncertaintyError, providerTurnCleanupError } from '@agen-ai/provider-kit';
import type {
  ProviderRunTurnContext,
} from "@agen-ai/provider-kit";

import { GROK_BUILD_QUEUED_REQUEST_BYTES, GROK_BUILD_QUEUED_REQUEST_LIMIT } from './constants.js';
import { mapGrokBuildTurnNotification } from "./mapper.js";
import { openGrokBuildNativeRequest } from './mapperInteractions.js';
import {
  cancelGrokBuildTurnEvents,
  createGrokBuildTurnStartEvents,
  failGrokBuildTurn,
} from "./mapperLifecycle.js";
import { completeGrokBuildTools } from './mapperTools.js';
import { completeGrokBuildContent } from './mapperContent.js';
import { resumedGrokBuildTurnEvents, withdrawnGrokBuildRequestEvents } from "./mapperRequests.js";
import { createGrokBuildTurnMappingState, type GrokBuildPendingRequest } from "./mapperTypes.js";
import type { GrokBuildNativeRequest } from './nativeRequests.js';
import { grokBuildUnrestoredSettingWarnings } from './sessionSettings.js';
import { grokBuildEffortOmissionWarnings } from './effortOmissions.js';
import { finalizeGrokBuildTurnSettlement } from "./turnFinalization.js";
import { createGrokBuildTurnPublication } from './turnPublication.js';
import { teardownGrokBuildTurn } from './turnTeardown.js';
import { grokBuildIdleGapOutputs, grokBuildUsageCheckpoint } from "./usageOutput.js";
import {
  GrokBuildInitialTurnError,
  grokBuildTurnReasonCode,
} from "./turnErrors.js";
import {
  type GrokBuildRetainedTurnContext,
} from "./turnContext.js";
import type { GrokBuildTurnQueueEvent } from "./turnEvents.js";
import {
  createInitialGrokBuildTurn,
  type RunGrokBuildTurnDependencies,
} from "./turnInitialization.js";

// ------------------------------------------------------------------------------------------------
//                Requests
// ------------------------------------------------------------------------------------------------

function inputSummary(command: ProviderRunTurnContext): string {
  return (
    command.summary ??
    command.parts
      .filter((part) => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
  );
}

/** Requests the turn never read get Grok's own cancel; an overflowed queue's wait for the session's stop. */
function cancelQueuedRequests(retained: GrokBuildRetainedTurnContext): void {
  try {
    for (let event = retained.queue.poll(); event; event = retained.queue.poll()) {
      if (event.kind === 'request') event.request.cancel();
    }
  } catch {
    // A failed queue ends its turn by stopping the session, whose boundary answers every request.
  }
}

async function closeAbandonedTurn(
  dependencies: RunGrokBuildTurnDependencies,
  retained: GrokBuildRetainedTurnContext,
): Promise<void> {
  retained.status = "terminal";
  await teardownGrokBuildTurn({ retained, runtime: dependencies.runtime, cancelGraceMs: dependencies.cancelGraceMs,
    reason: 'grok_build_turn_stream_abandoned' });
  await retained.runtimeAccess.complete().catch(() => undefined);
  await dependencies.runtime.stop();
}

// ------------------------------------------------------------------------------------------------
//                Turn Execution
// ------------------------------------------------------------------------------------------------

export function runGrokBuildTurn(
  command: ProviderRunTurnContext,
  dependencies: Omit<RunGrokBuildTurnDependencies, 'publication'>,
): AsyncIterable<AgentProviderOutput> {
  const publication = createGrokBuildTurnPublication();
  return publication.stream(runTurn(command, { ...dependencies, publication }));
}

async function* runTurn(
  command: ProviderRunTurnContext,
  dependencies: RunGrokBuildTurnDependencies,
): AsyncIterable<AgentProviderOutput> {
  let retained: GrokBuildRetainedTurnContext;
  let terminal = false;
  let sessionStopped = false;
  const settlePreparation = async (shouldStop: boolean) => {
    const settlement = shouldStop ? dependencies.runtime.stop() : Promise.resolve();
    dependencies.onPreparationSettled(settlement);
    await settlement;
  };
  try {
    retained = await createInitialGrokBuildTurn({ command, dependencies });
  } catch (error) {
    await settlePreparation(command.signal?.aborted === true);
    if (!(error instanceof GrokBuildInitialTurnError)) throw error;
    const state = createGrokBuildTurnMappingState();
    const occurredAt = dependencies.now().toISOString();
    yield* createGrokBuildTurnStartEvents({ context: error.context, occurredAt, inputSummary: inputSummary(command) });
    yield* grokBuildEffortOmissionWarnings(error.context, occurredAt, dependencies.runtime.pendingEffortOmissions(), dependencies.readConfiguration);
    yield* failGrokBuildTurn({ context: error.context, state, occurredAt, reasonCode: error.reasonCode });
    await dependencies.runtime.stop();
    return;
  }
  await settlePreparation(!retained.promptSubmitted
    && (retained.cancelController.signal.aborted || command.signal?.aborted === true));
  const context = retained.mappingContext;
  const state = retained.mappingState;
  const lease = retained.runtimeAccess;
  const runSignal = command.signal;
  const waiting: GrokBuildNativeRequest[] = [];
  let waitingBytes = 0;
  let active: { readonly pending: GrokBuildPendingRequest } | undefined;
  const cancelWaiting = () => {
    for (const request of waiting.splice(0)) request.cancel();
    waitingBytes = 0;
  };
  /** A waiting request Grok withdrew, or one already answered or cancelled, holds no place and no bytes. */
  const releaseSettledWaiting = () => {
    for (let index = waiting.length - 1; index >= 0; index -= 1) {
      if (waiting[index]!.settled()) waitingBytes -= waiting.splice(index, 1)[0]!.retainedBytes;
    }
  };
  const cancelOpenRequests = () => {
    active?.pending.native.cancel();
    cancelWaiting();
  };
  // An interrupted prompt leaves no request unanswered: ACP requires `cancelled` for every pending one.
  retained.cancelController.signal.addEventListener('abort', cancelOpenRequests, { once: true });
  const retireActive = function* (occurredAt: string, resolution?: readonly AgentProviderOutput[], failed = false): Iterable<AgentProviderOutput> {
    if (!active) return;
    const { pending } = active;
    active = undefined;
    if (resolution) yield* resolution;
    else {
      pending.native.cancel();
      if (!pending.resolutionEmitted) yield* withdrawnGrokBuildRequestEvents({ context, occurredAt, pending });
    }
    yield* dependencies.publication.release();
    // Grok reports its subagent's own tool elsewhere, so close this approval's separate subject here.
    if (pending.syntheticToolKey !== undefined) yield* completeGrokBuildTools({
      context, state, occurredAt, toolKey: pending.syntheticToolKey,
      status: failed ? 'failed' : pending.status === 'resolved' ? 'completed' : 'canceled',
    });
  };

  try {
    if (dependencies.state.materializationRevision !== lease.materializationRevision) {
      dependencies.state.materializationRevision = lease.materializationRevision;
      yield createAgentLifecycleOutput({
        type: "process.started",
        occurredAt: dependencies.now().toISOString(),
        message: "Grok Build provider materialization started.",
      });
    }
    const startedAt = dependencies.now().toISOString();
    yield* createGrokBuildTurnStartEvents({ context, occurredAt: startedAt, inputSummary: inputSummary(command) });
    yield* grokBuildEffortOmissionWarnings(context, startedAt, dependencies.runtime.pendingEffortOmissions(), dependencies.readConfiguration);
    yield* grokBuildUnrestoredSettingWarnings({ context, occurredAt: startedAt, settings: lease.takeUnrestoredSettings() });

    while (!terminal) {
      runSignal?.throwIfAborted();
      const ready = !active ? waiting.shift() : undefined;
      if (ready) waitingBytes -= ready.retainedBytes;
      const event: GrokBuildTurnQueueEvent = ready ? { kind: 'request', request: ready } : await retained.queue.next(runSignal);
      const occurredAt = dependencies.now().toISOString();
      switch (event.kind) {
        case 'request_unavailable': {
          if (active?.pending !== event.pending) continue;
          yield* retireActive(occurredAt);
          if (retained.status === 'waiting_for_request') {
            lease.resume();
            retained.status = 'active';
            yield* resumedGrokBuildTurnEvents({ context, occurredAt });
          }
          continue;
        }
        case 'request_resolved': {
          if (active?.pending !== event.pending) continue;
          yield* retireActive(occurredAt, event.outputs);
          continue;
        }
        case 'notification': {
          const outputs = mapGrokBuildTurnNotification({ notification: event.notification, context, state, occurredAt }).events;
          const subject = active?.pending.subjectItemId;
          yield* dependencies.publication.forward(outputs, subject);
          continue;
        }
        case 'request': {
          const request = event.request;
          if (request.settled() || retained.cancelController.signal.aborted) {
            request.cancel();
            continue;
          }
          if (active) {
            releaseSettledWaiting();
            if (waiting.length >= GROK_BUILD_QUEUED_REQUEST_LIMIT
              || waitingBytes + request.retainedBytes > GROK_BUILD_QUEUED_REQUEST_BYTES) {
              request.cancel();
            } else {
              waiting.push(request);
              waitingBytes += request.retainedBytes;
            }
            continue;
          }
          const opened = openGrokBuildNativeRequest({ request, context, state, occurredAt }, dependencies.publication);
          if ('event' in opened) {
            yield opened;
            request.cancel();
            continue;
          }
          active = { pending: opened.pending };
          const pending = opened.pending;
          request.signal.addEventListener('abort', () => {
            if (pending.status !== 'pending' && !request.refused?.()) return;
            pending.status = 'withdrawn';
            try { retained.queue.push({ kind: 'request_unavailable', pending }); } catch { /* the turn already ended */ }
          }, { once: true });
          lease.waitForUser();
          retained.status = 'waiting_for_request';
          yield* opened.outputs;
          continue;
        }
        case 'idle_gap':
          yield* dependencies.publication.forward([...grokBuildIdleGapOutputs({ context, state, occurredAt, gap: event.gap })]);
          continue;
        case 'prompt_completed':
        case 'prompt_rejected': {
          retained.status = 'terminal';
          cancelWaiting();
          yield* retireActive(occurredAt);
          yield* finalizeGrokBuildTurnSettlement({
            retained,
            event,
            now: dependencies.now,
            stopSession: async () => {
              await dependencies.runtime.stop();
              sessionStopped = true;
            },
          });
          terminal = true;
          return;
        }
        default:
          throw event.error;
      }
    }
  } catch (error) {
    terminal = true;
    retained.status = "terminal";
    if (retained.promptSubmitted && !retained.promptResponseObserved) {
      await teardownGrokBuildTurn({ retained, runtime: dependencies.runtime, cancelGraceMs: dependencies.cancelGraceMs, reason: error });
    }
    cancelOpenRequests();
    let reported = retained.promptSubmitted && !(error instanceof ProviderTurnUncertaintyError)
      ? new ProviderTurnUncertaintyError({ cause: error }) : error;
    if (!sessionStopped) {
      try {
        await dependencies.runtime.stop();
        sessionStopped = true;
      } catch (cleanupError) {
        reported = providerTurnCleanupError(reported, cleanupError);
      }
    }
    if (retained.promptSubmitted) {
      const occurredAt = dependencies.now().toISOString();
      yield* retireActive(occurredAt, undefined, true);
      if (!(error instanceof AgentProviderContractError)) {
        yield* completeGrokBuildContent({ context, state, occurredAt, status: 'failed' });
        yield* completeGrokBuildTools({ context, state, occurredAt, status: 'failed' });
        yield* grokBuildUsageCheckpoint({ context, state, occurredAt, reason: 'observation_interrupted' });
      }
      throw reported;
    }
    const occurredAt = dependencies.now().toISOString();
    yield* retained.cancellationAttempt || retained.cancelController.signal.aborted
      ? cancelGrokBuildTurnEvents({ context, state, occurredAt, reason: "grok_build_turn_canceled" })
      : failGrokBuildTurn({ context, state, occurredAt, reasonCode: grokBuildTurnReasonCode(reported) });
  } finally {
    retained.cancelController.signal.removeEventListener('abort', cancelOpenRequests);
    cancelOpenRequests();
    cancelQueuedRequests(retained);
    if (!terminal) {
      terminal = true;
      await closeAbandonedTurn(dependencies, retained);
    }
    retained.queue.close();
    if (dependencies.state.retainedTurn === retained) dependencies.state.retainedTurn = null;
  }
}
