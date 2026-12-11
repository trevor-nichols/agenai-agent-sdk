// ------------------------------------------------------------------------------------------------
//                teardown.ts - The one way a Codex turn is ended: its native interrupt, or a cancel before Codex has it - Dependencies: client
// ------------------------------------------------------------------------------------------------

import type { AgentProviderTurnInterruptionResult } from '@agen-ai/agent-runtime';

import { CodexAppServerRequestError } from '../client.js';
import { codexMethodUnoffered, codexUnsupportedError } from '../client/unoffered.js';
import { createCodexCallWaiters, type CodexCallWaiters } from '../client/joinedCall.js';
import { withCodexDeadline } from '../deadline.js';
import type { CodexNativeSessionResources, CodexNativeTurnState } from './contracts.js';

/** A turn the application stopped reading still gets Codex's interrupt; this bounds that dispatch. */
const CODEX_ABANDONED_TURN_INTERRUPT_TIMEOUT_MS = 5_000;

export interface CodexTurnTeardownInput {
  readonly signal?: AbortSignal;
  /** Stops work that has not reached Codex yet (input preparation before `turn/start`). */
  readonly cancelPreparation: () => void;
  /** Ends the process when the turn's identity could not be learned, so no unowned native turn survives. */
  readonly invalidateMaterialization?: () => Promise<void>;
}

function failed(code: string, message: string): AgentProviderTurnInterruptionResult {
  return { status: 'failed', error: { code, message, category: 'unknown', recovery: { kind: 'unknown' } } };
}

const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Stops a native start (`turn/start`, `thread/compact/start`) only before it is written: once Codex may have
 * it, the turn it starts is Codex's to run until its interrupt, so the start stays owned until Codex answers.
 */
export function createCodexStartAbort(inputSignal: AbortSignal | undefined, written: () => boolean): {
  readonly signal?: AbortSignal;
  readonly cleanup: () => void;
} {
  if (!inputSignal) return { cleanup: () => undefined };
  const controller = new AbortController();
  const abort = () => {
    if (!written()) controller.abort(inputSignal.reason);
  };
  if (inputSignal.aborted) abort();
  else inputSignal.addEventListener('abort', abort, { once: true });
  return { signal: controller.signal, cleanup: () => inputSignal.removeEventListener('abort', abort) };
}

/** How long a close waits before it sends an interrupt Codex refused again. */
export const CODEX_INTERRUPT_RETRY_MS = 25;

/** A pause that never holds the process open. */
export const codexPause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });

export { waitForCodexCaller as codexUntilAborted } from '../client/joinedCall.js';

const ACCEPTED: AgentProviderTurnInterruptionResult = Object.freeze({ status: 'accepted' });

/**
 * Interrupts the native turn the running execution started, which stays owned until Codex reports its
 * terminal. A repeated control for the same native turn joins the first dispatch, which no caller's signal carries:
 * each caller waits on its settlement with its own. Every outcome is returned: `accepted` once Codex acknowledged the
 * interrupt or its receipt was deferred or lost after the write, or the caller's own wait ended, `canceled` when
 * the execution has written no `turn/start` (an earlier turn it waits on keeps its own interrupt), `failed`
 * when Codex refused, had already ended the turn, or nothing could be dispatched.
 */
export function createCodexTurnTeardown(options: Readonly<{
  materialization: CodexNativeSessionResources;
  state: CodexNativeTurnState;
}>) {
  const { materialization, state } = options;
  type Dispatch = {
    readonly waiters: CodexCallWaiters<'interrupt'>;
    readonly turnId: string;
    readonly outcome: Promise<AgentProviderTurnInterruptionResult>;
    /** Reports once that the write was never sent, if every application caller of it left on its own; `callers` joins with its start's group. */
    readonly unsentOwed: (callers?: CodexCallWaiters<'interrupt'>) => void;
  };
  let dispatch: Dispatch | null = null;
  /** A repeated interrupt of this running turn needs no new write unless Codex later refuses the deferred receipt. */
  type InterruptReceipt = { readonly turnId: string; lost: boolean };
  let accepted: InterruptReceipt | null = null;

  const interrupt = async (receipt: InterruptReceipt, forClose: boolean, waiters: CodexCallWaiters<'interrupt'>, unsent: () => void): Promise<AgentProviderTurnInterruptionResult> => {
    let written = false;
    try {
      await materialization.client.interruptTurn({
        threadId: materialization.threadId, turnId: receipt.turnId, waiters, beforeSeal: forClose, keepOnceSent: forClose, onProviderExecutionStarted: () => { written = true; },
        onReceiptDeferred: () => undefined,
        onDeferredRefusal: () => {
          if (dispatch?.waiters === waiters) dispatch = null;
          if (accepted === receipt) accepted = null;
        },
      });
      return ACCEPTED;
    } catch (error) {
      if (codexMethodUnoffered(error, 'turn/interrupt')) {
        return { status: 'failed', error: codexUnsupportedError('codex_turn_interrupt_unsupported', 'The running Codex does not offer turn/interrupt.') };
      }
      if (error instanceof CodexAppServerRequestError) {
        return failed('codex_turn_interrupt_rejected', 'Codex refused to interrupt the active turn.');
      }
      if (!written) {
        unsent();
        return failed('codex_turn_interrupt_unavailable', reason(error));
      }
      receipt.lost = true;
      return ACCEPTED;
    }
  };

  const dispatchInterrupt = (turnId: string, signal: AbortSignal | undefined, observer: 'application' | 'close' | 'abandon',
    callers?: CodexCallWaiters<'interrupt'>): Promise<AgentProviderTurnInterruptionResult> => {
    if (accepted?.turnId === turnId) return Promise.resolve(ACCEPTED);
    let current = dispatch?.turnId === turnId ? dispatch : undefined;
    if (!current) {
      accepted = null;
      const receipt = { turnId, lost: false };
      const waiters = createCodexCallWaiters('interrupt');
      // A write the close's seal refused, or one an ended process never took: a caller that left, told its interrupt
      // would be sent, is owed that it was not, once none of its callers still waits for it. A start's callers join
      // only once Codex names the turn, one after another, so those still waiting are seen in their start's group.
      let unsent = false;
      let reported = false;
      const startCallers = new Set<CodexCallWaiters<'interrupt'>>();
      const unsentOwed = (joining?: CodexCallWaiters<'interrupt'>) => {
        if (joining) startCallers.add(joining);
        if (!unsent || reported || !waiters.departedOnItsOwn() || [...startCallers].some((start) => start.state() === 'waiting')) return;
        reported = true;
        materialization.client.reportUnsentInterrupt();
      };
      const outcome = interrupt(receipt, observer === 'close', waiters, () => {
        unsent = true;
        unsentOwed();
      });
      current = { turnId, outcome, waiters, unsentOwed };
      const dispatched = current;
      dispatch = dispatched;
      // A refusal, or an outcome no answer confirmed, leaves the interrupt owed: the next control dispatches its own.
      void outcome.then((result) => {
        if (dispatch !== dispatched) return;
        dispatch = null;
        if (result.status === 'accepted' && !receipt.lost) accepted = receipt;
      });
    }
    // The close joins the interrupt as its own; a returned reader's teardown only observes it. A caller that left before
    // Codex named the turn joins only now, judged at its own departure.
    const wait = observer === 'application' ? current.waiters.wait : observer === 'close' ? current.waiters.observeAsCleanup : current.waiters.observe;
    const result = wait(current.outcome, signal, ACCEPTED);
    if (observer === 'application') current.unsentOwed(callers);
    return result;
  };

  // Callers can leave before Codex names the turn. A failed start then settles one shared interrupt intent.
  type StartReceipt = string | AgentProviderTurnInterruptionResult;
  const starts = new WeakMap<Promise<string | null>, { receipt: Promise<StartReceipt>; waiters: CodexCallWaiters<'interrupt'> }>();

  const teardown = async (input: CodexTurnTeardownInput): Promise<AgentProviderTurnInterruptionResult> => {
    const start = state.executionTurnStart;
    if (!start) {
      input.cancelPreparation();
      return { status: 'canceled' };
    }
    let pending = starts.get(start);
    if (!pending) {
      const waiters = createCodexCallWaiters('interrupt');
      const receipt = start.then((turnId) => turnId ?? failed('codex_turn_interrupt_unavailable',
        'Codex turn cancellation could not be sent because the start response did not include a turn id.'), async (error: unknown) => {
        await input.invalidateMaterialization?.();
        return failed('codex_turn_interrupt_unavailable', error instanceof CodexAppServerRequestError
          ? 'Codex refused to start the turn being canceled.' : reason(error));
      }).catch((error: unknown) => failed('codex_turn_interrupt_unavailable', reason(error))).then((result) => {
        starts.delete(start);
        if (typeof result !== 'string' && waiters.state() === 'departed') materialization.client.reportUnsentInterrupt();
        return result;
      });
      pending = { receipt, waiters };
      starts.set(start, pending);
    }
    const callers = pending.waiters;
    const outcome = pending.receipt.then((turnId) => {
      if (typeof turnId !== 'string') return turnId;
      if (state.activeTurnId !== turnId) return failed('codex_turn_interrupt_turn_ended', 'Codex had already ended the turn.');
      return dispatchInterrupt(turnId, input.signal, 'application', callers);
    });
    return pending.waiters.wait(outcome, input.signal, ACCEPTED);
  };

  return Object.freeze({
    teardown,
    /** Codex's interrupt of native turn `turnId`, joining a dispatch as the close's own, without registering a public waiter. */
    interruptForClose: (turnId: string, signal: AbortSignal) => dispatchInterrupt(turnId, signal, 'close'),
    /**
     * The application stopped reading a turn Codex may still be running, possibly before Codex acknowledged
     * its `turn/start`: once the receipt names the turn, Codex gets its interrupt, and the connection keeps
     * reading until Codex ends that turn, so its end frees the session with no reader. A start Codex refused
     * or never received has no turn to interrupt.
     */
    abandon(turnStart: Promise<string | null>): void {
      void turnStart.then((turnId) => {
        if (turnId === null || state.activeTurnId !== turnId) return;
        void materialization.client.nativeTurnEnd(turnId);
        return withCodexDeadline(CODEX_ABANDONED_TURN_INTERRUPT_TIMEOUT_MS, (signal) => dispatchInterrupt(turnId, signal, 'abandon'));
      }, () => undefined);
    },
    retire(): void {
      dispatch = null;
      accepted = null;
    },
  });
}

export type CodexTurnTeardown = ReturnType<typeof createCodexTurnTeardown>;
