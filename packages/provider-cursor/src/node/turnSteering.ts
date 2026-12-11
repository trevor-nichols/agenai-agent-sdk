// ------------------------------------------------------------------------------------------------
//                turnSteering.ts - Native steering acknowledgement and follow-up ownership
// ------------------------------------------------------------------------------------------------

import type { AgentTurnSteeringResult } from '@agen-ai/agent-runtime';
import { awaitSignal, createAbortScope } from '@agen-ai/provider-kit';
import { createCursorJoinedWrite } from './joinedWrite.js';
import { cursorError, type CursorNative } from './native.js';
import type { CursorRun } from './options.js';

export function createCursorSteering(native: CursorNative, signal: AbortSignal) {
  const available = Promise.withResolvers<void>();
  const followUps: CursorRun[] = [];
  let owned: CursorRun | undefined;
  let finished = false;
  let activeSteer: Promise<AgentTurnSteeringResult> | undefined;
  let userAppends = 0;
  let modelWorked = false;
  let steeringInput: { afterAppend: number; consumed: PromiseWithResolvers<boolean> } | undefined;
  let steeringFenced = false;
  return {
    startup: available.promise,
    ready(run: CursorRun) { owned = run; available.resolve(); },
    observe(type: unknown) {
      if (type === 'model-call-completed' || type === 'turn-ended') modelWorked = true;
      if (type === 'user-message-appended') {
        userAppends++;
        if (modelWorked && steeringInput && userAppends > steeringInput.afterAppend) steeringInput.consumed.resolve(true);
      }
    },
    retire() {
      finished = true;
      steeringInput?.consumed.resolve(false);
      available.resolve();
    },
    async queuedRuns() {
      await activeSteer;
      return new Set(followUps);
    },
    async steer(text: string, callerSignal?: AbortSignal): Promise<AgentTurnSteeringResult> {
      const scope = callerSignal ? createAbortScope({ ownerSignal: signal, callerSignal }) : undefined;
      const startupSignal = scope?.signal ?? signal;
      try {
        await awaitSignal({ operation: available.promise, signal: startupSignal });
        startupSignal.throwIfAborted();
      } catch {
        return { status: 'rejected', error: cursorError('cursor_steer_aborted', 'Steering was canceled before dispatch.') };
      } finally { scope?.dispose(); }
      if (!owned || finished || signal.aborted || !owned.steer || activeSteer || steeringFenced || followUps.length >= 16) {
        return Promise.resolve({ status: 'rejected', error: cursorError('cursor_steer_unavailable', 'Cursor steering is unavailable for this run.') });
      }
      const steer = owned.steer;
      // Cursor enters the original turn through send(). Its local callbacks
      // can omit that initial append. A follow-up append belongs to this
      // attempt only after the original prompt has produced model work.
      const attempt = { afterAppend: userAppends, consumed: Promise.withResolvers<boolean>() };
      steeringInput = attempt;
      const write = createCursorJoinedWrite();
      const waiter = write.enter();
      const sent = native.dispatch('steer run', 'run.steer', () => steer.call(owned, text), write);
      activeSteer = sent.then(
        async (receipt): Promise<AgentTurnSteeringResult> => {
          if (receipt === 'complete_delivered' && await attempt.consumed.promise) return { status: 'delivered' };
          if (receipt === 'revert_to_followup') return {
            status: 'rejected', error: cursorError('cursor_steer_revert_to_followup', 'Send this text as the next turn.'),
          };
          if (typeof receipt === 'object' && receipt?.outcome === 'queued' && receipt.run) followUps.push(receipt.run);
          steeringFenced = true;
          return { status: 'delivery_uncertain', error: cursorError('cursor_steer_unconfirmed', 'Cursor did not confirm consumption by this turn.') };
        },
        (cause): AgentTurnSteeringResult => {
          steeringFenced = true;
          return { status: 'delivery_uncertain', error: write.abandoned
            ? cursorError('cursor_steer_unconfirmed', 'Steering was sent; the caller stopped waiting for Cursor.')
            : native.failure(cause, 'steer run').error };
        },
      ).finally(() => { activeSteer = undefined; steeringInput = undefined; });
      // A caller's abort ends its own wait; the dispatched steer stays this turn's until it settles,
      // and its outcome is reported then.
      return write.observe(activeSteer, callerSignal, () => ({
        status: 'delivery_uncertain', error: cursorError('cursor_steer_unconfirmed', 'Steering was sent; the caller stopped waiting for Cursor.'),
      }), { waiter });
    },
  };
}
