// ------------------------------------------------------------------------------------------------
//                requests.ts - One turn's request routing, deadlines and native settlement - Dependencies: protocol, runtime
// ------------------------------------------------------------------------------------------------

import { parseAgentRequestResolutionFor, type AgentRequest, type AgentRequestResolution, type AgentTurnId } from "@agen-ai/agent-protocol";

import { AgentHostError, hostError } from "./errors.js";
import { startHostTimer } from "./limits.js";
import type { NativeInstance, NativeSession, NativeTurn, ResolutionRefusal } from "./native/index.js";
import type { Outcome } from "./outcome.js";
import type { AgentHostTurnHandlers } from "./types.js";

type Dispatched = Outcome<undefined, ResolutionRefusal>;

/**
 * One request from `request.opened` until the harness settles it. `sent` is what the host dispatched: the application's
 * own decision (`answer`) or the host's cancel; `lost` marks a decision the harness did not accept.
 */
interface OpenRequest {
  readonly request: AgentRequest;
  /** Aborts when the application can no longer answer. */
  readonly answerable: AbortController;
  sent: "answer" | "cancel" | null;
  lost: boolean;
  /** The harness said the host's cancel found nothing pending; the turn must retire the request by the deadline. */
  awaiting: boolean;
  retired: "unavailable" | "completed" | null;
  settled: boolean;
  /** Aborts the native resolution in flight when the deadline passes before its receipt arrives. */
  dispatch: ((reason: unknown) => void) | null;
  /** An answer in flight outlived a deadline: the next one ends the turn natively. */
  overdue: boolean;
  /** Whether a deadline is running; a phase the host starts after one passed gets its own. */
  armed: boolean;
  stopDeadline: () => void;
}

export interface TurnRequestsInput {
  readonly turn: NativeTurn;
  readonly native: NativeInstance;
  readonly session: NativeSession;
  readonly turnId: AgentTurnId;
  readonly onRequest: AgentHostTurnHandlers["onRequest"];
  readonly requestTimeoutMs: number | undefined;
  /** Runs work the turn joins before it settles. */
  readonly own: <Value>(operation: () => Value | Promise<Value>) => Promise<Value>;
}

function canceled(request: AgentRequest): AgentRequestResolution {
  return { requestKind: request.requestKind, requestId: request.requestId, disposition: "canceled" } as AgentRequestResolution;
}

const timedOut = () => new DOMException("The request timed out.", "TimeoutError");
const describe = (outcome: Dispatched | "deadline") => outcome === "deadline" ? "deadline"
  : outcome.kind === "refused" ? outcome.reason : outcome.kind;

/** Requests are answered one at a time, as the runtime admits; every one is settled natively or its turn is ended natively. */
export function createTurnRequests(input: TurnRequestsInput) {
  const { turn, own, native, session } = input;
  let current: OpenRequest | null = null;
  let failure: Readonly<{ error: unknown }> | undefined;
  let unsettled: { readonly error: AgentHostError; closed: boolean } | undefined;

  /** A dispatch still in flight keeps its deadline: only its receipt, or the deadline aborting it, ends it. */
  const stop = (open: OpenRequest, reason: DOMException) => {
    if (open.dispatch === null) open.stopDeadline();
    if (!open.answerable.signal.aborted) open.answerable.abort(reason);
  };
  const settle = (open: OpenRequest) => {
    open.settled = true;
    stop(open, new DOMException("The request is settled.", "AbortError"));
    if (current === open) current = null;
  };
  const retire = (open: OpenRequest, reason: "unavailable" | "completed") => {
    open.retired = reason;
    stop(open, new DOMException("The request is no longer answerable.", "AbortError"));
    if (current === open) current = null;
    if (open.sent === null || open.awaiting || reason === "completed") open.settled = true;
  };
  /**
   * The harness did not settle a request, so the host ends the turn natively, bounded by the request deadline: an
   * interruption, or closing the session. The session is not handed out again from this tick until the turn has ended,
   * and a later deadline while it runs closes the session at once.
   */
  const teardown = async (outcome: Dispatched | "deadline") => {
    const owner = unsettled ??= { error: hostError("agent_host_request_unsettled",
      `The provider left a request unsettled (${describe(outcome)}); the host ended turn ${input.turnId} natively.`), closed: false };
    const ended = await native.endTurn(session, input.turnId, "teardown", input.requestTimeoutMs);
    owner.closed ||= ended.kind !== "settled" || ended.value === "closed";
  };
  /** One deadline bounds the request until the harness settles it; a phase the host itself starts gets a fresh one. */
  const arm = (open: OpenRequest) => {
    open.stopDeadline();
    open.armed = true;
    if (input.requestTimeoutMs !== undefined) open.stopDeadline = startHostTimer(input.requestTimeoutMs, () => expire(open));
  };
  /**
   * A dispatch in flight is aborted. The host's own cancel is the last phase, so its deadline starts the turn's native
   * teardown in the same tick, which its receipt never holds back; an answer gets one fresh deadline for its receipt
   * and the fallback cancel, and ends the turn natively if it outlives that too.
   */
  const expire = (open: OpenRequest) => {
    open.armed = false;
    if (open.dispatch !== null) {
      open.dispatch(timedOut());
      if (open.sent === "cancel" || open.overdue) return void own(() => teardown("deadline"));
      open.overdue = true;
      return arm(open);
    }
    if (open.settled) return;
    if (!open.answerable.signal.aborted) open.answerable.abort(timedOut());
    if (open.awaiting) {
      settle(open);
      void own(() => teardown("deadline"));
    } else if (open.sent === null) {
      arm(open);
      void own(() => cancel(open));
    }
  };
  /** A dispatch settles when its receipt arrives; one the host starts after the deadline passed gets a fresh deadline. */
  const dispatch = async (open: OpenRequest, resolution: AgentRequestResolution): Promise<Dispatched> => {
    if (!open.armed) arm(open);
    const sent = turn.resolve(resolution);
    open.dispatch = sent.abort;
    try {
      return await sent.outcome;
    } finally {
      open.dispatch = null;
      if (open.settled) open.stopDeadline();
    }
  };
  /** The receipt says nothing is pending; the request is settled when the turn retires it, or the turn is ended at the deadline. */
  const awaitRetirement = (open: OpenRequest) => {
    if (open.retired !== null) return settle(open);
    open.awaiting = true;
    arm(open);
  };
  /** The host's cancel: after a decision the harness did not accept, only its delivery settles the request. */
  const cancel = async (open: OpenRequest): Promise<void> => {
    if (open.settled || open.sent === "cancel" || (open.sent === "answer" && !open.lost)) return;
    open.sent = "cancel";
    const outcome = await dispatch(open, canceled(open.request));
    if (outcome.kind === "settled" || open.retired === "completed") return settle(open);
    if (!open.lost && outcome.kind === "refused" && outcome.reason !== "pending") return awaitRetirement(open);
    if (!open.lost && outcome.kind === "uncertain" && open.retired !== null) return settle(open);
    settle(open);
    await teardown(outcome);
  };
  /** The application's decision; one the harness refuses while the request stays open falls back to the host's cancel. */
  const answer = async (open: OpenRequest, resolution: AgentRequestResolution): Promise<void> => {
    if (resolution.disposition === "canceled") return cancel(open);
    if (open.settled || open.sent !== null) return;
    open.sent = "answer";
    const outcome = await dispatch(open, resolution);
    if (outcome.kind === "settled" || open.retired === "completed") return settle(open);
    open.lost = true;
    if (outcome.kind === "refused" && (outcome.reason === "pending" || (outcome.reason === "mismatch" && open.retired === null))) return cancel(open);
    settle(open);
    await teardown(outcome);
  };

  const opened = (request: AgentRequest) => {
    if (current !== null) retire(current, "unavailable");
    const open: OpenRequest = { request, answerable: new AbortController(), sent: null, lost: false, awaiting: false, retired: null,
      settled: false, dispatch: null, overdue: false, armed: false, stopDeadline: () => {} };
    current = open;
    arm(open);
    const onRequest = input.onRequest;
    if (onRequest === undefined) {
      void own(() => cancel(open));
      return;
    }
    const signal = open.answerable.signal;
    const answered = Promise.resolve().then(() => onRequest(request, signal));
    answered.catch(() => undefined);
    const withdrawn = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    withdrawn.catch(() => undefined);
    void own(async () => {
      let resolution: AgentRequestResolution;
      try {
        const reply = await Promise.race([answered, withdrawn]);
        resolution = reply === null ? canceled(request) : parseAgentRequestResolutionFor(request, reply);
      } catch (error) {
        if (signal.aborted) return;
        failure ??= { error };
        resolution = canceled(request);
      }
      if (!signal.aborted) await answer(open, resolution);
    });
  };

  return Object.freeze({
    opened,
    unavailable: (requestId: string) => { if (current?.request.requestId === requestId) retire(current, "unavailable"); },
    /** The turn ended: its terminal retires the open request; an abandoned reader leaves a dispatch in flight to its receipt. */
    ended: (completed: boolean) => {
      const open = current;
      if (open === null) return;
      if (completed) return retire(open, "completed");
      stop(open, new DOMException("The turn ended.", "AbortError"));
      if (open.sent === null || open.awaiting) settle(open);
    },
    /**
     * Takes the open request from the application while `action` ends the turn natively. If the action fails it rejects at
     * once; the host's cancel of the request it took runs owned by the turn, which joins it before it settles.
     */
    withdraw: <Value>(action: () => Promise<Value>): Promise<Value> => own(async () => {
      const open = current !== null && !current.settled ? current : null;
      if (open !== null && !open.answerable.signal.aborted) open.answerable.abort(new DOMException("The turn is being interrupted.", "AbortError"));
      try {
        return await action();
      } catch (error) {
        if (open !== null) void own(() => cancel(open)).catch(() => undefined);
        throw error;
      }
    }),
    failure: () => failure,
    unsettled: () => unsettled,
  });
}
