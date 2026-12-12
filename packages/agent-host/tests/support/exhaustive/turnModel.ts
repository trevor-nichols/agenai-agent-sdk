// ------------------------------------------------------------------------------------------------
//                turnModel.ts - The turn and session-ending contract as a pure model over the harness's own record
// ------------------------------------------------------------------------------------------------

import { AgentHostCleanupError, type AgentHostSteeringResult } from "../../../src/index.js";
import type { NativeSession } from "./turnProvider.js";

export interface TurnCall {
  readonly operation: string;
  /**
   * An interruption issued once the host could see an ending: a close requested, dispatched or settled, or a terminal it
   * read. An iterator that ended while the turn owns work reaches the host only once that work settles.
   */
  readonly endingBefore?: boolean;
  /** An interruption issued while the session held a failed close that no close had recovered. */
  readonly closeFailedBefore?: boolean;
  settled?: Readonly<{ ok: boolean; value?: unknown; error?: unknown }>;
}


/** Each returned or rejected value against the harness's record when it settled. */
export function checkTurnResult(sessions: readonly NativeSession[], call: TurnCall): string[] {
  const { ok, value, error } = call.settled!;
  const native = sessions[0]!;
  const violations: string[] = [];
  if (call.operation === "interrupt" && ok && !native.interrupted && !native.turnEnded && !native.closed) {
    violations.push("interrupt-resolved-without-native-proof");
  }
  /** A provider that cannot interrupt refuses with a `TypeError`, which is right only when no ending existed to join as it was issued. */
  const joinable = !(error instanceof TypeError) || call.endingBefore === true;
  /**
   * The runtime refuses every control on a session it fenced before dispatch, and a turn's own end reaches the host only once
   * the work it owns has settled: on a fenced session only a close is an ending the interruption can join.
   */
  const ended = native.closed || native.closesInFlight > 0 || (native.turnEnded && !native.uncertain);
  if (call.operation === "interrupt" && !ok && !(error instanceof AgentHostCleanupError) && native.interruption !== "failed" && ended && joinable) {
    violations.push("interrupt-refused-beside-native-ending");
  }
  /** Disposal and a retry answer for every session the host opened, a branch included; the rest for the turn's own. */
  const failedAny = (call.operation === "dispose" || call.operation === "retry" ? sessions : [native])
    .some((each) => each.uncertain || each.closeFailed || each.cleanupFailed || each.closeOwed);
  if (!ok && error instanceof AgentHostCleanupError && !failedAny) violations.push(`${call.operation}-owner-without-native-failure`);
  /** A session holding a failed close answers an interruption with that close's owner until a close succeeds. */
  if (call.operation === "interrupt" && call.closeFailedBefore === true && !native.closed && !(error instanceof AgentHostCleanupError)) {
    violations.push("interrupt-ignored-failed-close");
  }
  if (call.operation === "steer" && ok) {
    const { status } = value as AgentHostSteeringResult;
    if ((status === "delivered") !== (native.steering === "delivered")) violations.push("steering-result-disagrees");
    if ((status === "accepted") !== (native.steering === "accepted")) violations.push("steering-result-disagrees");
    if (status === "rejected" && native.steering !== undefined && native.steering !== "rejected") violations.push("steering-result-disagrees");
  }
  const released = call.operation === "stream" && value === "released";
  if ((call.operation === "run" || call.operation === "stream") && ok && !released && !native.completed) {
    violations.push("run-completed-without-native-terminal");
  }
  const answers = call.operation === "close" ? sessions.filter((each) => each.sessionId === native.sessionId) : sessions;
  if ((call.operation === "close" || call.operation === "dispose") && ok && answers.some((each) => !each.closed)) {
    violations.push(`${call.operation}-settled-before-native-close`);
  }
  return violations;
}

/**
 * Each native call against the harness's record in the moment it arrives. `ownerExposed`: a failed close's cleanup owner
 * reached the application, and no retry, close or disposal of the application's is in flight or came since, so no one may
 * close the session again yet (a disposal retries each owner it inherits once).
 */
export function checkTurnDispatch(kind: string, session: NativeSession | undefined, ownerExposed: boolean): string[] {
  if (session === undefined) return [];
  if (kind === "close" && ownerExposed) return ["close-dispatched-without-recovery-owner"];
  if (kind === "close" && session.closesInFlight > 0) return ["close-dispatched-beside-close"];
  if (kind === "interrupt" && session.interruptsInFlight > 0) return ["interrupt-dispatched-beside-interrupt"];
  if (["interrupt", "steer", "resolve"].includes(kind) && session.closed) return [`${kind}-dispatched-after-close`];
  return [];
}
