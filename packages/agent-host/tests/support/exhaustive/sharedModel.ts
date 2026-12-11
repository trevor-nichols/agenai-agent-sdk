// ------------------------------------------------------------------------------------------------
//                sharedModel.ts - Sign-in beside sessions as a pure model over both harness records
// ------------------------------------------------------------------------------------------------

import { AgentHostCleanupError } from "../../../src/index.js";
import { owned } from "./loginModel.js";
import type { NativeLogin } from "./loginProvider.js";
import type { NativeSession } from "./turnProvider.js";

/**
 * Each session opening or resumption the application started: whether its native open was dispatched and returned,
 * whether a sign-out reached the harness while it was in flight, and whether its call settled.
 */
export interface Opening {
  readonly sessionId: string;
  /** `reopen`: a parked handle's next turn reopening its native session. */
  readonly kind: "open" | "resume" | "reopen";
  dispatched: boolean;
  returned: boolean;
  overlapped: boolean;
  settled: boolean;
}

export interface SharedTruth {
  readonly login: NativeLogin;
  readonly sessions: readonly NativeSession[];
  readonly openings: readonly Opening[];
  /** The store holds a save or a delete of this session it has not answered. */
  readonly writing: (kind: "save" | "delete", sessionId: string) => boolean;
}

export interface SharedCall {
  readonly operation: string;
  readonly opening?: Opening;
  /** A sign-out command whose native sign-out reached the harness. */
  reached?: boolean;
  settled?: Readonly<{ ok: boolean; value?: unknown; error?: unknown }>;
}

/** The harness is changing its sign-in: a login reader runs, or a sign-out is in flight or unconfirmed. */
const changingSignIn = ({ login }: SharedTruth) => login.signingOut || login.signOutsInFlight > 0
  || [...login.attempts.values()].some((attempt) => attempt.reader === "live");
const nativeOf = (truth: SharedTruth, sessionId: string) => truth.sessions.findLast((session) => session.sessionId === sessionId);
/**
 * A native opening the host can still install or must still roll back, as the harness and store see it: its native open
 * has not returned, its record's save is unanswered, or its rollback (the close, then the record's delete) is in flight.
 */
export const inFlight = (truth: SharedTruth, opening: Opening) => opening.dispatched && !opening.settled
  && (!opening.returned || truth.writing("save", opening.sessionId) || truth.writing("delete", opening.sessionId)
    || (nativeOf(truth, opening.sessionId)?.closesInFlight ?? 0) > 0);

/**
 * Each native call in the moment it arrives: no session opens during a sign-in change, no login starts beside an opening,
 * and no turn starts on a session whose opening a sign-out overlapped, since that opening must not install.
 */
export function checkSharedDispatch(truth: SharedTruth, kind: string, sessionId?: string): string[] {
  if (kind === "open" && changingSignIn(truth)) return ["native-open-during-sign-in-change"];
  if (kind === "turn" && truth.openings.findLast((opening) => opening.sessionId === sessionId)?.overlapped === true) {
    return ["turn-started-after-refused-install"];
  }
  if (kind === "start" && truth.openings.some((opening) => inFlight(truth, opening))) return ["login-dispatched-beside-opening"];
  return [];
}

/**
 * Each returned or rejected value against both records when it settled. A sign-out may reach the harness beside the
 * openings admitted before it, but none of them installs, and it settles only once each has installed or rolled back.
 */
export function checkSharedResult(truth: SharedTruth, call: SharedCall): string[] {
  const { ok, error } = call.settled!;
  const violations: string[] = [];
  if (call.opening?.overlapped === true && ok) violations.push("session-installed-during-sign-in-change");
  if (call.reached === true && truth.openings.some((opening) => inFlight(truth, opening))) violations.push("sign-out-settled-beside-opening");
  const native = call.opening === undefined ? undefined : nativeOf(truth, call.opening.sessionId);
  if (call.operation === "open" && !ok && !(error instanceof AgentHostCleanupError) && native !== undefined && !native.closed && native.closesInFlight === 0) {
    violations.push("opening-failed-left-native-session");
  }
  const sessionsOpen = truth.sessions.some((session) => !session.closed);
  if (call.operation === "dispose" && ok && (sessionsOpen || [...truth.login.attempts.values()].some(owned) || truth.login.signingOut)) {
    violations.push("dispose-settled-before-native-end");
  }
  if (call.operation === "sign_out" && ok && truth.login.account !== "unauthenticated") violations.push("sign-out-reported-without-confirmation");
  const ran = call.opening === undefined ? truth.sessions[0] : native;
  if (call.operation === "run" && ok && ran?.completed !== true) violations.push("run-completed-without-native-terminal");
  return violations;
}
