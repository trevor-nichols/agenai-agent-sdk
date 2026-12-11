// ------------------------------------------------------------------------------------------------
//                providerSession.ts - OpenCode provider session ports, each a view of the session's one owner
// ------------------------------------------------------------------------------------------------

import type { AgentManagedContentCatalog } from '@agen-ai/agent-protocol';
import type {
  AgentProviderSession,
  AgentProviderSessionContext,
  AgentProviderTurnExecution,
  AgentRequestResolutionResult,
  AgentTurnSteeringResult,
} from '@agen-ai/agent-runtime';
import { createProviderSessionBinding } from '@agen-ai/provider-kit';

import { createOpenCodeCollaborationGraph } from './collaboration.js';
import { createOpenCodeCollaborationControl } from './collaborationControl.js';
import { invokeOpenCodeCompaction, isOpenCodeCompactionOutput } from './compaction.js';
import { openCodeSessionSelections } from './configurationCatalog.js';
import { createOpenCodeConfigurationPort } from './configurationPort.js';
import type { OpenCodeDisplay } from './displayText.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import { createOpenCodeSessionEnvironment } from './environment/session.js';
import { createOpenCodeCarried } from './events/types.js';
import { OPENCODE_OPERATION_CATALOG, OPENCODE_REVERT_OPERATION_IDS } from './interactionCatalog.js';
import { openCodeReceiptWithin, openCodeResolutionResult } from './requests/delivery.js';
import { OpenCodeAnswerRefusal, type OpenCodeRequestReply } from './requests/types.js';
import type { OpenCodeMaterializationRuntime } from './materializationRuntime.js';
import { invokeOpenCodeRevert } from './revert.js';
import { awaitOpenCodeSteer, interruptOpenCodeTurn, OPENCODE_STEER_INACTIVE, openCodeSteeringResult, openCodeTurnTarget, submitOpenCodeSteer } from './steering.js';
import { createOpenCodeSessionClose } from './sessionClose.js';
import { createOpenCodeSessionOwner, OpenCodeProviderSessionError, type OpenCodeReservation } from './sessionOwner.js';
import { createOpenCodeSessionSettings } from './sessionSettings.js';
import { tellOpenCodeSessionStop } from './sessionStop.js';
import { createOpenCodeControlDispatch, openCodeCallerStream, openCodeCallerWait, OpenCodeWriteCallers } from './joinedCalls.js';
import { openCodeControlRefused } from './teardown.js';
import { assertOpenCodeSessionTakesImages } from './inputCapability.js';
import { OpenCodeTurnError } from './turnErrors.js';
import { createOpenCodeReferenceResolver } from './contentReferences.js';
import { prepareOpenCodePrompt, type OpenCodePrompt } from './turnInput.js';
import { runOpenCodeTurn, type OpenCodeTurnDependencies } from './turnRunner.js';
import { observeOpenCodeApplication } from './applicationCallbacks.js';

export { OpenCodeProviderSessionError } from './sessionOwner.js';

const UNAVAILABLE = (code: string, message: string) => ({
  status: 'rejected', requestState: 'unavailable', error: { code, message, category: 'unknown', recovery: { kind: 'unknown' } },
} as const satisfies AgentRequestResolutionResult);

const REFUSED = (code: string) => ({ code, message: 'OpenCode refused the request.', category: 'provider', recovery: { kind: 'none' } } as const);
const STEER_REFUSALS: Readonly<Record<string, string>> = {
  opencode_image_input_unadvertised: 'The session\'s current OpenCode model lists no image input.',
  opencode_content_reference_unknown: 'The session\'s OpenCode no longer lists a referenced skill or agent.',
};
const UNCONFIRMED = (code: string) => ({ code, message: 'OpenCode did not answer; it may have applied the request.', category: 'unknown', recovery: { kind: 'unknown' } } as const);

/** One provider session bound to one OpenCode session; the runtime starts OpenCode when its work needs it. */
export function createOpenCodeProviderSession(input: {
  readonly context: AgentProviderSessionContext;
  readonly nativeSessionId: string;
  readonly runtime: OpenCodeMaterializationRuntime;
  readonly effectiveSettings: () => OpenCodeEffectiveSettings | undefined;
  readonly display: OpenCodeDisplay;
  readonly managedContent?: AgentManagedContentCatalog;
  readonly now: () => Date;
  /** A content-free diagnostic: what close could not put back. */
  readonly warn?: (reasonCode: string) => void;
  /** Close's one deadline, from its first call, for everything it does (`sessionOwner.ts`). */
  readonly closeDeadlineMs?: number;
}) {
  const { display, runtime } = input;
  const graph = createOpenCodeCollaborationGraph(display);
  graph.bindRoot(input.nativeSessionId);
  runtime.onExecutionSettled((sessionId, evidence) => { graph.settle(sessionId, evidence, input.now().toISOString()); });
  const configuration = { current: input.context.configuration };
  const settings = createOpenCodeSessionSettings({ nativeSessionId: input.nativeSessionId, selections: openCodeSessionSelections(configuration.current),
    attached: runtime.server === 'attached', ...(input.warn ? { warn: input.warn } : {}) });
  const owner = createOpenCodeSessionOwner({ runtime, nativeSessionId: input.nativeSessionId,
    ...(input.closeDeadlineMs === undefined ? {} : { deadlineMs: input.closeDeadlineMs }) });
  const dependencies: OpenCodeTurnDependencies = {
    runtime, owner, graph, display, settings, carried: createOpenCodeCarried(),
    turns: { active: null }, closeAttempt: () => owner.attempt(), nativeSessionId: input.nativeSessionId, now: input.now, ...(input.warn ? { warn: input.warn } : {}),
  };
  /** The turn reserved, by its id: its prompt may still be unsent. */
  let starting: { readonly turnId: string; readonly reservation: OpenCodeReservation } | undefined;
  const joinSteer = createOpenCodeControlDispatch<AgentTurnSteeringResult>();
  const assertOpen = () => { if (!owner.isOpen()) throw new OpenCodeProviderSessionError('opencode_provider_session_closed'); };
  const effective = () => runtime.current()?.effective() ?? input.effectiveSettings();
  /** A read port's server: acquired through the owner, so none starts once close began. */
  const readable = async () => {
    const reservation = owner.reserve('read');
    try { return await owner.acquire(reservation); } finally { reservation.release(); }
  };
  const closeBody = createOpenCodeSessionClose({ owner, runtime, settings, turns: dependencies.turns, nativeSessionId: input.nativeSessionId, effective,
    turn: () => starting?.reservation, operation: () => (owner.exclusive()?.kind === 'operation' ? owner.exclusive() : undefined),
    ...(input.warn ? { warn: input.warn } : {}) });

  let callbackClose: DOMException | undefined;
  const close = (closeInput: Parameters<AgentProviderSession['close']>[0], source?: 'application' | 'disposal') => {
    const reason = new DOMException(`OpenCode work was aborted because the session closed (${closeInput.reason ?? 'other'}).`, 'AbortError');
    const active = owner.exclusive();
    const fromOutput = source !== 'disposal' && active?.kind === 'operation' && isOpenCodeCompactionOutput(active.signal);
    const work = owner.close(() => closeBody(reason), reason, source, closeInput.signal);
    if (fromOutput && owner.closing.reason === reason) callbackClose = reason;
    return work;
  };
  const session: AgentProviderSession = {
    binding: createProviderSessionBinding({ conversationId: input.nativeSessionId }),
    startTurn(turnInput) {
      const reservation = owner.reserve('turn', turnInput.signal);
      const reserved = { turnId: turnInput.turnId, reservation };
      const callers = new OpenCodeWriteCallers();
      callers.include(runtime.cleanupWrites);
      callers.stoppable();
      starting = reserved;
      // While a refresh holds output the turn's own teardown waits behind it, so a cancellation tells OpenCode to stop at once.
      const canceled = () => {
        const active = dependencies.turns.active;
        if (active?.turnId !== turnInput.turnId || !active.promptSubmitted || active.interrupted || !active.materialization.router.holding()) return;
        void interruptOpenCodeTurn(active, input.nativeSessionId, { owner: callers }).catch(() => undefined);
      };
      const leave = callers.wait();
      let reading = false;
      const release = () => {
        if (starting === reserved) starting = undefined;
        reservation.release();
      };
      const outputs = openCodeCallerStream((async function* () {
        reading = true;
        try {
          yield* runOpenCodeTurn({ ...input.context, configuration: configuration.current, ...turnInput, signal: reservation.signal,
            providerConversationId: input.nativeSessionId }, dependencies, reservation,
            { owner: callers, leave, ...(turnInput.signal ? { signal: turnInput.signal } : {}) });
        } finally {
          release();
        }
      })(), turnInput.signal, leave, {
        onLeave: () => { if (!reading) release(); },
        onWithdraw() {
          owner.stop(reservation, new DOMException('The OpenCode turn reader closed.', 'AbortError'));
          canceled();
        },
      });
      return Object.freeze<AgentProviderTurnExecution>({
        turnId: turnInput.turnId,
        outputs,
        async resolveRequest(request) {
          const caller = 'callerSignal' in request ? request.callerSignal ?? undefined : request.signal;
          request.signal?.throwIfAborted();
          const control = owner.reserve('control');
          const callers = new OpenCodeWriteCallers();
          callers.include(runtime.cleanupWrites);
          const leave = callers.wait();
          try {
            const active = dependencies.turns.active;
            const open = active?.requests.active();
            if (!active || active.turnId !== turnInput.turnId || !open || open.pending.canonicalRequestId !== request.resolution.requestId
              || open.pending.status !== 'open') {
              return UNAVAILABLE('opencode_request_unavailable', 'OpenCode settled the request or the turn ended before the answer.');
            }
            let reply: OpenCodeRequestReply;
            try {
              reply = open.answer(request.resolution);
            } catch (error) {
              if (error instanceof OpenCodeAnswerRefusal) return error.result;
              throw error;
            }
            const { pending } = open;
            // Marked before the application's callback, so nothing it does answers the request a second time.
            pending.status = 'answering';
            void observeOpenCodeApplication(request.onProviderExecutionStarted, input.warn);
            // Authorized again as it is sent, after any writer before it; once sent, close reads its answer before disposing.
            let sent: Promise<Awaited<ReturnType<typeof active.materialization.reply>>>;
            try {
              sent = owner.dispatch(control, () => active.materialization.reply({ kind: pending.kind, sessionId: pending.sessionId,
                nativeId: pending.nativeId }, reply, () => { request.signal?.throwIfAborted(); owner.authorize(control); }, callers));
            } catch (error) {
              pending.status = 'open';
              throw error;
            }
            const delivery = sent.then((receipt) => {
              pending.status = receipt.kind === 'delivered' ? 'answered' : 'open';
              if (receipt.kind === 'delivered') pending.resolutionEmitted = true;
              return receipt;
            }, (error: unknown) => {
              pending.status = 'open';
              throw error;
            });
            pending.answering = delivery.then(() => undefined, () => undefined);
            void delivery.then((receipt) => active.consumer.signal({ pending, receipt }), () => undefined);
            return openCodeResolutionResult(await openCodeReceiptWithin(delivery, caller, leave));
          } finally {
            leave();
            control.release();
          }
        },
      });
    },
    interruption: { kind: 'supported', async interruptTurn(request) {
      request.signal?.throwIfAborted();
      assertOpen();
      const active = dependencies.turns.active;
      // A turn whose prompt is not yet sent stops before it sends it: OpenCode has nothing of it to interrupt. A setting write
      // of it already sent stays recorded as possibly applied, for OpenCode's next report to settle.
      if (!active || active.turnId !== request.turnId || !active.promptSubmitted) {
        if (starting?.turnId === request.turnId) owner.stop(starting.reservation, request.reason);
        return { status: 'completed' };
      }
      const control = owner.reserve('control', request.signal);
      try {
        const result = await openCodeCallerWait(interruptOpenCodeTurn(active, input.nativeSessionId,
          { signal: control.signal, admit: () => owner.authorize(control, true) }), control.signal, () => ({ kind: 'unconfirmed' as const }));
        if (result.kind === 'settled') return { status: result.attributed ? 'completed' : 'accepted' };
        if (openCodeControlRefused(result.error)) return { status: 'failed', error: REFUSED('opencode_interrupt_refused') };
        return { status: 'accepted' };
      } finally {
        control.release();
      }
    } },
    steering: { kind: 'supported', async steerTurn(request): Promise<AgentTurnSteeringResult> {
      const control = owner.reserve('control', request.signal);
      try {
        const active = dependencies.turns.active;
        if (!active || active.turnId !== request.turnId || !active.promptAccepted) return { status: 'rejected', error: OPENCODE_STEER_INACTIVE };
        let prompt: OpenCodePrompt;
        try {
          prompt = await openCodeCallerWait(prepareOpenCodePrompt({ parts: request.parts,
            resolveReferences: createOpenCodeReferenceResolver(active.materialization.client), signal: control.signal }), control.signal);
          if (prompt.images > 0) {
            await openCodeCallerWait(assertOpenCodeSessionTakesImages(active.materialization, input.nativeSessionId,
              active.materialization.effective(), control.signal), control.signal);
          }
        } catch (error) {
          if (!(error instanceof OpenCodeTurnError)) throw error;
          return { status: 'rejected', error: { code: error.reasonCode, message: STEER_REFUSALS[error.reasonCode] ?? 'OpenCode cannot take this steer input.',
            category: 'provider', recovery: { kind: 'none' } } };
        }
        const { ingress } = active.materialization.router;
        // The turn's own prompt entry, never a later prompt's.
        const target = () => openCodeTurnTarget(ingress, input.nativeSessionId, active.promptInbox);
        // OpenCode runs a steer sent after the turn's execution ended in an execution of its own, which no turn owns.
        if (target().ended) return { status: 'rejected', error: OPENCODE_STEER_INACTIVE };
        return await joinSteer(JSON.stringify([request.turnId, prompt.body]), async (callers) => {
          let inbox: string | undefined;
          try {
            inbox = await submitOpenCodeSteer({ materialization: active.materialization, sessionId: input.nativeSessionId, prompt,
              admit() {
                if (target().ended) throw new OpenCodeTurnError('opencode_steer_turn_inactive');
                owner.authorize(control, true);
              },
              callers });
          } catch (error) {
            if (error instanceof OpenCodeProviderSessionError) throw error;
            if (error instanceof OpenCodeTurnError) return { status: 'rejected', error: OPENCODE_STEER_INACTIVE };
            return openCodeControlRefused(error) ? { status: 'rejected', error: REFUSED('opencode_steer_refused') }
              : { status: 'delivery_uncertain', error: UNCONFIRMED('opencode_steer_unconfirmed') };
          }
          if (!inbox) return { status: 'delivery_uncertain', error: UNCONFIRMED('opencode_steer_receipt_invalid') };
          return openCodeSteeringResult(await awaitOpenCodeSteer({ ingress, inbox: active.materialization.inbox, inboxId: inbox, target, callers }));
        }, { signal: control.signal, onAbort: () => ({ status: 'delivery_uncertain', error: UNCONFIRMED('opencode_steer_unconfirmed') }) }, runtime.cleanupWrites);
      } finally {
        control.release();
      }
    } },
    configuration: createOpenCodeConfigurationPort({ configuration, owner, settings, runtime, display, effective, nativeSessionId: input.nativeSessionId,
      sessionId: input.context.sessionId, now: input.now, assertOpen, ...(input.warn ? { warn: input.warn } : {}) }),
    operations: {
      kind: 'supported',
      listOperations() { assertOpen(); return OPENCODE_OPERATION_CATALOG; },
      async invokeOperation(operation) {
        const reservation = owner.reserve('operation', operation.signal);
        const callers = new OpenCodeWriteCallers();
        callers.include(runtime.cleanupWrites);
        callers.stoppable();
        const leave = callers.wait(operation.signal);
        const acquire = () => owner.acquire(reservation);
        const gated = (client: Parameters<typeof owner.gated>[1]) => owner.gated(reservation, client);
        let callback: void | Promise<void> = undefined;
        const started = {
          onProviderExecutionStarted: () => { callback = observeOpenCodeApplication(operation.onProviderExecutionStarted, input.warn); },
          ...(input.warn ? { warn: input.warn } : {}),
        };
        const reverting = (Object.values(OPENCODE_REVERT_OPERATION_IDS) as readonly string[]).includes(operation.invocation.operationId);
        const work = async () => {
          try {
            if (reverting) {
              return await invokeOpenCodeRevert({ invocation: operation.invocation, nativeSessionId: input.nativeSessionId, acquire, gated, ...started,
                signal: reservation.signal, owner: callers });
            }
            return await invokeOpenCodeCompaction({ invocation: operation.invocation, sessionId: input.context.sessionId,
              observationTurnId: operation.observationTurnId, nativeSessionId: input.nativeSessionId, runtime, acquire, gated,
              dispatched: reservation.dispatched, owner: callers, graph, display, now: input.now, ...(operation.onOutput ? { onOutput: operation.onOutput } : {}),
              ...started, signal: reservation.signal, ...(operation.signal ? { caller: operation.signal } : {}), closing: owner.closing, ended: reservation.release });
          } finally {
            reservation.release();
            await openCodeCallerWait(Promise.resolve(callback), operation.signal, () => undefined);
            if (callbackClose) throw callbackClose;
          }
        };
        const result = work();
        return openCodeCallerWait(result, operation.signal, () => {
          // At the frame bound compaction can hand back an accepted receipt once the native withdrawal or interrupt is owned.
          if (!reverting && reservation.dispatched() && runtime.current()?.router.backpressure().aborted) return result;
          throw operation.signal?.reason;
        }, leave);
      },
    },
    managedContent: input.managedContent
      ? { kind: 'supported', listManagedContent: () => { assertOpen(); return input.managedContent!; } }
      : { kind: 'unsupported' },
    environment: createOpenCodeSessionEnvironment({ materialization: readable, display, now: input.now,
      ...(input.warn ? { warn: input.warn } : {}) }),
    collaboration: createOpenCodeCollaborationControl({ graph, display, owner, now: input.now, ...(input.warn ? { warn: input.warn } : {}) }),
    generatedResources: { kind: 'unsupported' },
    close: (request) => close(request),
  };
  // Close's own outcome is close's, never the stop it makes.
  const stopping = (error: unknown) => error === callbackClose ? error : owner.stopping(error);
  const frozen = Object.freeze(tellOpenCodeSessionStop(session, stopping, new Set(['close', 'binding'])));
  return { session: frozen, close, closeWork: owner.work };
}
