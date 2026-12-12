// ------------------------------------------------------------------------------------------------
//                loginModel.ts - The login contract as a pure model over the harness's own record
// ------------------------------------------------------------------------------------------------

import { AgentHostCleanupError, AgentHostError, type AgentHostAuthenticationState } from "../../../src/index.js";
import { enteredAt, type NativeAttempt, type NativeLogin } from "./loginProvider.js";

const TERMINAL = new Set(["succeeded", "failed", "canceled", "expired"]);
export const isTerminal = (phase: string) => TERMINAL.has(phase);
export const codeOf = (error: unknown) => error instanceof AgentHostError ? error.code : error instanceof AgentHostCleanupError ? "cleanup" : "foreign";

/** The harness still runs the attempt or holds its typed input. */
export const owned = (attempt: NativeAttempt | undefined) => attempt !== undefined && (attempt.reader === "live" || attempt.inputLive);
/** The login deadline still bounds the attempt: the harness owns it, or its reader threw and nothing has ended it since. */
export const expirable = (attempt: NativeAttempt) => owned(attempt)
  || (attempt.threw === true && attempt.terminal === undefined && attempt.canceledAt === undefined);

/**
 * Whether the harness's record so far proves the attempt ended in `phase`. Success needs a completed sign-in, from the
 * reader or a receipt. Otherwise the reader's own terminal outcome decides; without one, only a definitive cancel, or a
 * reader that ended before any ending began while no typed input could still bring the result, ends the attempt. A
 * `canceled` outcome the harness reports once a `canceled` receipt ended the attempt is that cancel's, not its own.
 */
export function proves(attempt: NativeAttempt, phase: string): boolean {
  if (phase === "succeeded") return attempt.signedIn;
  if (attempt.signedIn) return false;
  const byCancel = attempt.terminal === "canceled" && attempt.canceledBy === "canceled" && attempt.terminalAt! >= attempt.canceledAt!;
  const definitive = attempt.canceledAt !== undefined && (attempt.terminal === undefined || byCancel);
  if (phase === "canceled") return attempt.terminal === "canceled" || definitive;
  if (phase === "expired") return attempt.terminal === "expired" || (definitive && attempt.expired);
  return attempt.terminal === "failed" || definitive
    || (attempt.terminal === undefined && attempt.reader === "ended" && attempt.endedBeforeCancel && attempt.inputsInFlight === 0 && attempt.threw !== true);
}

/** The first terminal phase each attempt published: a later state of the attempt keeps it. */
export type Decisions = Map<string, string>;
/** The output offset of the latest terminal prompt each attempt published, kept beside its decisions. */
const offsets = new WeakMap<Decisions, Map<string, number>>();

/** Every state the host publishes or returns: a current account, and a terminal phase only on native proof, once. */
export function checkState(native: NativeLogin, now: number, state: AgentHostAuthenticationState, decisions: Decisions): string[] {
  const violations: string[] = [];
  const last = native.transitions.filter((at) => at <= now).at(-1) ?? -1;
  if (state.account.status !== "unknown" && enteredAt(state.account.checkedAt) < last) violations.push("account-predates-transition");
  if (state.flowId === null) return violations;
  const attempt = native.attempts.get(state.flowId);
  if (attempt === undefined) return [...violations, "state-of-unknown-attempt"];
  if (isTerminal(state.phase) && !proves(attempt, state.phase)) violations.push(`${state.phase}-published-without-native-proof`);
  if (state.interaction?.kind === "terminal") {
    const published = offsets.get(decisions) ?? new Map<string, number>();
    offsets.set(decisions, published);
    if (state.interaction.outputOffset < (published.get(state.flowId) ?? 0)) violations.push("interaction-regressed");
    else published.set(state.flowId, state.interaction.outputOffset);
  }
  const decided = decisions.get(state.flowId);
  if (decided !== undefined && state.phase !== decided) violations.push("terminal-phase-changed");
  if (decided === undefined && isTerminal(state.phase)) decisions.set(state.flowId, state.phase);
  return violations;
}

export interface LoginCall {
  readonly operation: string;
  /** The attempt a command names, and the data its typed input carries. */
  readonly target?: string;
  readonly data?: string;
  /** The attempt already left native work unsettled when the command was issued: a cleanup owner may predate it. */
  readonly ownedBefore?: boolean;
  /** The harness's latest prompt for the target accepted typed input when the command was issued. */
  readonly acceptingBefore?: boolean;
  /**
   * A teardown issued while the harness was signing out unconfirmed, with no sign-out in flight and no attempt it still
   * owns: the native sign-outs dispatched by then. It may expose a cleanup owner only after confirming natively itself.
   */
  readonly signOutsBefore?: number;
  /** The attempts that existed when the command was issued: a retry answers only for their work. */
  readonly attemptsAtIssue?: readonly string[];
  settled?: Readonly<{ ok: boolean; value?: unknown; error?: unknown }>;
}

/** Each returned or rejected value against the harness's record when it settled. */
export function checkResult(native: NativeLogin, call: LoginCall): string[] {
  const { ok, value, error } = call.settled!;
  const violations: string[] = [];
  const target = call.target === undefined ? undefined : native.attempts.get(call.target);
  const state = value as AgentHostAuthenticationState;
  if (ok && call.target !== undefined && state.flowId !== call.target) violations.push("result-of-another-attempt");
  if (call.operation === "cancel" && ok) {
    if (!isTerminal(state.phase)) violations.push("cancel-returned-nonterminal-phase");
    if (target?.reader !== "ended") violations.push("cancel-settled-before-reader-ended");
    if ((target?.signedIn === true) !== (state.phase === "succeeded")) violations.push("cancel-result-disagrees-with-sign-in");
  }
  if (call.operation === "respond" && ok) {
    const taken = target?.inputs.find((input) => input.data === call.data);
    if (taken?.value === undefined || !taken.value.startsWith("completed") || (target!.canceledAt !== undefined && target!.canceledAt <= taken.at!)) {
      violations.push("input-accepted-against-native");
    }
  }
  /** An input that never reached the harness may return only an owner of the attempt's other unsettled work, then or since. */
  const ownedNow = target !== undefined && (target.inputLive || target.unproven || target.cancelsInFlight > 0);
  if (call.operation === "respond" && !ok && error instanceof AgentHostCleanupError && call.ownedBefore !== true && !ownedNow
    && target?.inputs.some((input) => input.data === call.data) !== true) {
    violations.push("cleanup-owner-without-native-dispatch");
  }
  const reached = target?.inputs.some((input) => input.data === call.data) === true;
  if (call.operation.startsWith("respond") && !ok && !reached && call.acceptingBefore === true && target?.accepting === true
    && target.reader === "live" && target.terminal === undefined && target.canceledAt === undefined && !target.inputLive
    && ["agent_host_authentication_failed", "agent_host_authentication_input_unsupported"].includes(codeOf(error))) {
    violations.push("input-refused-while-harness-accepts");
  }
  if (call.operation === "cancel" && !ok && codeOf(error) === "agent_host_authentication_flow_unknown" && owned(target)) {
    violations.push("cancel-refused-while-attempt-owned");
  }
  const anyOwned = [...native.attempts.values()].some(owned);
  const earlier = (call.attemptsAtIssue ?? []).map((attemptId) => native.attempts.get(attemptId)!);
  if (call.operation === "retry" && ok && (earlier.some((each) => owned(each) || each.cancelsInFlight > 0) || native.signingOut)) {
    violations.push("retry-settled-before-native-end");
  }
  if (call.operation === "dispose" && ok && (anyOwned || native.signingOut)) violations.push("dispose-settled-before-native-end");
  if (!ok && error instanceof AgentHostCleanupError && call.signOutsBefore === native.signOutDispatches && native.signingOut) {
    violations.push("sign-out-owner-without-confirmation");
  }
  if (call.operation === "sign_out" && ok && native.account !== "unauthenticated") violations.push("sign-out-reported-without-confirmation");
  if (call.operation.endsWith("-abort") && ok) violations.push("aborted-read-fulfilled");
  return violations;
}

/** Each native call against the harness's record in the moment it arrives. */
export function checkDispatch(native: NativeLogin, kind: "start" | "input" | "cancel" | "sign_out", attemptId?: string): string[] {
  const attempt = attemptId === undefined ? undefined : native.attempts.get(attemptId);
  if (kind === "input" && attempt?.inputLive === true) return ["input-dispatched-beside-unsettled-input"];
  if (kind === "input" && attempt?.accepting === false) return ["input-dispatched-while-harness-refuses"];
  if (kind === "input" && attempt?.canceledAt !== undefined) return ["input-dispatched-after-definitive-cancel"];
  if (kind === "cancel" && attempt !== undefined && attempt.cancelsInFlight > 0) return ["cancel-dispatched-beside-cancel"];
  if (kind === "start" && [...native.attempts.values()].some((each) => each.reader === "live")) return ["login-overlaps-live-reader"];
  if (kind === "sign_out" && native.signOutsInFlight > 0) return ["sign-out-dispatched-beside-sign-out"];
  return [];
}
