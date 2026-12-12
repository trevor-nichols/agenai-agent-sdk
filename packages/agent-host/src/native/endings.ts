// ------------------------------------------------------------------------------------------------
//                endings.ts - Ending a running turn natively, settled only on proof - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentTurnId } from "@agen-ai/agent-protocol";
import type { AgentProviderSession } from "@agen-ai/agent-runtime";

import { providerFailure } from "../failures.js";
import type { InstanceLedger } from "../ledger.js";
import { startHostTimer } from "../limits.js";
import { refused, settled, uncertain, type Outcome } from "../outcome.js";
import { callNative } from "./calls.js";
import type { NativeSession, TurnEnding } from "./contracts.js";

/**
 * One turn's reader: whether its iterator has ended, whether it completed rather than being abandoned, whether it has
 * read the turn's terminal `turn.completed`, and who waits for it.
 */
export interface TurnReader {
  ended: boolean;
  completed: boolean;
  terminal: boolean;
  readonly waiters: Set<() => void>;
}

/**
 * Dispatch provenance for a control: the runtime calls `observe` in the tick it hands the control to the provider, so a
 * control that rejects before that reached no native work and is refused, and one that rejects after it is uncertain.
 */
export function dispatched() {
  let reached = false;
  return { observe: () => { reached = true; }, reached: () => reached };
}

/** A native ending of one session's turn in flight; a teardown that joins it escalates it to a close. */
interface Ending {
  readonly mode: "teardown" | "interrupt";
  result: Promise<Outcome<TurnEnding>>;
  readonly escalate: () => void;
}

interface EndingsInput {
  readonly ledger: InstanceLedger;
  readonly instanceId: string;
  readonly providerOf: (session: NativeSession) => AgentProviderSession;
  readonly reader: (session: NativeSession) => TurnReader | undefined;
  /** Closes natively; an outcome that does not settle carries the session fence's cleanup owner. */
  readonly closeTurn: (session: NativeSession) => Promise<Outcome<TurnEnding>>;
  /** The session's own ending, once one exists: a close in flight, a settled close, or a failed close and its owner. */
  readonly sessionEnding: (session: NativeSession) => Promise<Outcome<TurnEnding>> | undefined;
  /** Fences the session for an effect whose delivery is uncertain. */
  readonly fence: (session: NativeSession, error: unknown) => void;
}

export function turnEndings(input: EndingsInput) {
  const { ledger, providerOf } = input;
  const endings = new Map<NativeSession, Ending>();
  /**
   * Only `completed` and `canceled` settle an interruption: `accepted` and `waiting_for_request` leave the turn running.
   * A `failed` receipt, or a rejection before the runtime handed the interruption to the provider, refuses it.
   */
  const interrupt = async (session: NativeSession, turnId: AgentTurnId, reason: "user_requested" | "other"): Promise<Outcome> => {
    const interruption = providerOf(session).interruption;
    if (interruption.kind !== "supported") return refused(new TypeError(`Instance ${input.instanceId} cannot interrupt a turn.`));
    const dispatch = dispatched();
    try {
      const result = await callNative(ledger, "control", "work",
        (signal) => interruption.interruptTurn({ turnId, reason, signal, onProviderExecutionStarted: dispatch.observe }), undefined, session.sessionId);
      if (result.status === "failed") return refused(providerFailure(result.error, "The provider refused the interruption."));
      return result.status === "completed" || result.status === "canceled" ? settled() : uncertain();
    } catch (error) {
      if (!dispatch.reached()) return refused(providerFailure(error, "The interruption was refused before it reached the harness."));
      const failure = providerFailure(error, "The provider could not interrupt the turn.");
      input.fence(session, failure);
      return uncertain(failure);
    }
  };
  /** Whether the turn's iterator completed before `escalated`; a reader the runtime abandoned proves nothing. */
  const readerCompletes = async (session: NativeSession, escalated: Promise<void>): Promise<boolean> => {
    const reader = input.reader(session);
    if (reader === undefined) return true;
    if (!reader.ended) {
      let finish!: () => void;
      const ended = new Promise<void>((resolve) => { finish = resolve; });
      reader.waiters.add(finish);
      await Promise.race([ended, escalated]);
      reader.waiters.delete(finish);
    }
    return reader.completed;
  };
  /** After an escalation the close is dispatched while the interruption is still in flight; a settled close then joins it. */
  const escalate = async (session: NativeSession, interrupting: Promise<Outcome>): Promise<Outcome<TurnEnding>> => {
    const closing = await input.closeTurn(session);
    if (closing.kind === "settled") await interrupting;
    return closing;
  };

  /**
   * Ends a running turn natively, settling only on proof: a confirmed interruption, a turn whose iterator completed, a
   * turn whose terminal output the host already read (an interruption then has nothing to end and is not sent), or
   * a settled close. A session has one ending: one that already began (a close in flight, settled or failed) is the turn's
   * ending too, so nothing races it and, after a failed close, only that close's owner closes again. Its deadline, `boundMs`, starts as the interruption is dispatched; once it passes, or a teardown
   * joins this ending, the host dispatches the close at once, whatever the interruption is still doing. `teardown`: the
   * host must end the turn, so a refused or unsettled interruption is closed (at once without a deadline). `interrupt`:
   * the application asked, so a refused interruption refuses and the turn runs on, and an unsettled one waits for the
   * turn to complete until the deadline (without one, as long as the turn runs or until a teardown joins).
   */
  function endTurn(session: NativeSession, turnId: AgentTurnId, mode: "teardown" | "interrupt", boundMs: number | undefined)
    : Promise<Outcome<TurnEnding>> {
    const running = endings.get(session);
    if (running !== undefined) {
      if (mode === "interrupt") return running.result;
      running.escalate();
      return running.mode === "teardown" ? running.result
        : running.result.then((outcome) => outcome.kind === "refused" ? input.closeTurn(session) : outcome);
    }
    const ending = input.sessionEnding(session);
    if (ending !== undefined) return ending;
    if (mode === "interrupt" && input.reader(session)?.terminal === true) return Promise.resolve(settled<TurnEnding>("ended"));
    const escalated = Promise.withResolvers<void>();
    let wasEscalated = false;
    const current: Ending = { mode, result: Promise.resolve(settled<TurnEnding>("ended")), escalate: () => {
      wasEscalated = true;
      escalated.resolve();
    } };
    const stopTimer = boundMs === undefined ? () => {} : startHostTimer(boundMs, current.escalate);
    current.result = (async (): Promise<Outcome<TurnEnding>> => {
      const interrupting = interrupt(session, turnId, mode === "interrupt" ? "user_requested" : "other");
      const interruption = await Promise.race([interrupting, escalated.promise.then(() => null)]);
      if (interruption === null) return escalate(session, interrupting);
      if (interruption.kind === "refused") return mode === "interrupt" && !wasEscalated ? interruption : input.closeTurn(session);
      const certain = interruption.kind === "settled";
      if (certain && !wasEscalated && (mode === "interrupt" || boundMs === undefined)) return settled<TurnEnding>("interrupted");
      if (mode === "teardown" && boundMs === undefined && !certain) return input.closeTurn(session);
      if (await readerCompletes(session, escalated.promise)) return settled<TurnEnding>(certain ? "interrupted" : "ended");
      return input.closeTurn(session);
    })().finally(() => {
      stopTimer();
      endings.delete(session);
    });
    endings.set(session, current);
    return current.result;
  }

  return Object.freeze({
    endTurn,
    /** The session's turn has an ending in flight, which an interruption joins. */
    ending: (session: NativeSession) => endings.has(session),
    /** A close of the session began: the turn's ending in flight joins it rather than racing it with an interruption of its own. */
    escalate: (session: NativeSession) => endings.get(session)?.escalate(),
  });
}
