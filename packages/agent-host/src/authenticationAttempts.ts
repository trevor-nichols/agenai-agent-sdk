// ------------------------------------------------------------------------------------------------
//                authenticationAttempts.ts - A login attempt's native work and its one ending - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationFlow } from "@agen-ai/agent-protocol";
import type { AgentAuthenticationInput, AgentAuthenticationProgress } from "@agen-ai/agent-runtime";

import { CLEANUP_FAILED, INPUT_OVERTAKEN, failureOf, loginUnsettled, refused, type Failure } from "./authenticationFailures.js";
import type { AttemptView, AuthenticationMachine, Verdict } from "./authenticationMachine.js";
import type { Fence } from "./ledger.js";
import type { NativeInstance } from "./native/index.js";
import type { Recovery } from "./native/contracts.js";
import type { Outcome } from "./outcome.js";
import type { SerialQueue } from "./serial.js";
import type { AgentHostAuthenticationState } from "./types.js";

/** The joins for one attempt's native work; what the attempt owns and what it shows live in the machine. */
export interface Flow {
  readonly id: string;
  /** The machine's record of the attempt, whose latest publication every command that targets the attempt returns. */
  view: AttemptView | null;
  /** Settles when the provider's iterator has ended and the account is verified, with any fence the login left. */
  reader: Promise<Fence | null>;
  /** The account read after a completed sign-in, which runs beside the reader so a harness cleanup never waits on it. */
  verifying: Promise<void>;
  /** Typed input the harness took and has not answered: a cancel joins these, and no work of another attempt. */
  readonly inputs: Set<Promise<unknown>>;
  /** Their native receipts, which may carry the sign-in's own outcome: an ending decides only once they have arrived. */
  readonly receipts: Set<Promise<unknown>>;
  /** Set once the attempt's ending started: from then on no input is admitted, and every pending command joins it. */
  ended: boolean;
  /** The attempt's ending in flight or settled: every cancel source joins it; one that fails is replaced by the next source. */
  ending: Promise<Ended> | null;
}

/** How a round of an attempt's ending came out: settled (definitive receipt, reader joined), or refused or unsettled. */
export type Ended = Readonly<{ kind: "settled" }> | Readonly<{ kind: "refused" | "uncertain"; failure?: Failure }>;

export type CancelReason = "user_requested" | "timeout" | "shutdown" | "other";
export const CANCELED: Verdict = Object.freeze({ phase: "canceled" });
const INPUT_REFUSED = "The harness refused the sign-in input.";

export function createLoginAttempts(input: Readonly<{ native: NativeInstance; machine: AuthenticationMachine; queue: SerialQueue }>) {
  const { native, machine, queue } = input;
  const attempts = new Map<string, Flow>();
  /** Endings that settled definitively: the attempt they ended owns nothing more. */
  const settledEndings = new WeakSet<Promise<Ended>>();
  /** The attempt still owns native work, or a fence or an ending in flight: its ending decides it, whatever it published. */
  const owning = (flow: Flow) => {
    const attempt = machine.attempt(flow.id);
    return (attempt !== null && (attempt.relaying || attempt.reader === "live" || attempt.inputs > 0))
      || native.loginFence(flow.id) !== null || (flow.ending !== null && !settledEndings.has(flow.ending));
  };
  const result = (flow: Flow) => flow.view === null ? machine.state() : machine.result(flow.view);
  /** A fence's retry is teardown: it joins or starts the attempt's ending, before it joins any command. */
  const recovery = (attemptId: string) => (outcome: Outcome<unknown>): Recovery => {
    const failure = failureOf(outcome);
    return { errors: [failure === undefined ? loginUnsettled() : refused(CLEANUP_FAILED, failure)],
      retry: () => queue.recover(() => recoverAttempt(attemptId), async () => undefined) };
  };
  const recoverAttempt = async (attemptId: string) => {
    const flow = attempts.get(attemptId);
    let failure: Failure | undefined;
    if (flow !== undefined) {
      const ended = await endAttempt(flow, CANCELED, "other");
      failure = ended.kind === "settled" ? undefined : ended.failure;
    } else if (native.loginFence(attemptId) !== null) failure = failureOf(await native.cancelLogin(attemptId, "other", recovery(attemptId)));
    if (native.loginFence(attemptId) === null) return;
    throw failure === undefined ? loginUnsettled() : refused(CLEANUP_FAILED, failure);
  };
  /** What a teardown that joined an ending rejects with when the ending did not settle: the refusal, or the attempt's fence. */
  const endingFailure = (flow: Flow, ended: Ended) => ended.kind === "refused"
    ? refused("The harness could not cancel the sign-in.", ended.failure) : native.loginFence(flow.id)?.cleanup ?? loginUnsettled();
  /** The harness's first terminal outcome reaches the machine relayed or not; a completed sign-in reads the account in its new generation. */
  const progress = (flow: Flow, event: AgentAuthenticationProgress) => {
    const first = machine.attempt(flow.id)?.terminal === undefined && event.status !== "awaiting_user";
    machine.apply({ kind: "login_progress", attemptId: flow.id, progress: event });
    if (first && event.status === "completed") {
      const generation = machine.generation();
      flow.verifying = native.readSignIn().catch(() => undefined)
        .then((account) => { machine.apply({ kind: "login_verified", attemptId: flow.id, generation, account }); });
    }
  };
  /** Progress a validated receipt carried, whatever the receipt's status, reaches the same decision as the reader's. */
  const relay = (flow: Flow) => (events: readonly AgentAuthenticationProgress[]) => { for (const event of events) progress(flow, event); };
  /**
   * The attempt's one ending. Every cancel source (an explicit cancel, expiry, disposal, a fence's retry, a refused input)
   * joins the round in flight, so no second native cancel is dispatched beside it. Starting it closes input admission. A
   * definitive receipt joins the attempt's reader. The harness's own outcome decides the attempt; without one, a `canceled`
   * receipt decides `verdict` at once, and after a `completed` one, which a sign-in that won beside the cancel also returns,
   * the reader's end does. A round that ends any other way decides nothing and leaves the attempt fenced, and the next
   * source starts the next round. It never rejects: each caller maps its outcome.
   */
  const endAttempt = (flow: Flow, verdict: Verdict, reason: CancelReason): Promise<Ended> => {
    if (flow.ending !== null) return flow.ending;
    if (!owning(flow)) return Promise.resolve({ kind: "settled" });
    flow.ended = true;
    machine.apply({ kind: "login_ended", attemptId: flow.id });
    const attempt = machine.attempt(flow.id);
    const decided = attempt !== null && attempt.terminal !== undefined && attempt.inputs === 0 && native.loginFence(flow.id) === null;
    const round = decided ? drain(flow) : (async (): Promise<Ended> => {
      const outcome = await native.cancelLogin(flow.id, reason, recovery(flow.id), relay(flow));
      if (outcome.kind !== "settled") {
        const failure = failureOf(outcome);
        machine.apply({ kind: "cancel_unsettled", attemptId: flow.id, refused: outcome.kind === "refused" ? failure : undefined });
        return { kind: outcome.kind, ...(failure === undefined ? {} : { failure }) };
      }
      if (outcome.value.status === "canceled") machine.apply({ kind: "login_decided", attemptId: flow.id, verdict });
      await flow.reader;
      await Promise.allSettled([...flow.receipts]);
      await flow.verifying;
      machine.apply({ kind: "login_decided", attemptId: flow.id, verdict });
      return { kind: "settled" };
    })();
    flow.ending = round;
    void round.then((ended) => {
      if (ended.kind === "settled" && native.loginFence(flow.id) === null) settledEndings.add(round);
      else if (flow.ending === round) flow.ending = null;
    });
    return round;
  };
  /** An attempt its reader already decided, with no input and no fence, has nothing to cancel natively: its reader is aborted and joined. */
  const drain = async (flow: Flow): Promise<Ended> => {
    native.abortLogin(flow.id);
    await flow.reader;
    await flow.verifying;
    return { kind: "settled" };
  };
  /** Joins the attempt's ending for a command it caught in flight: it rejects under a confirmed ending, and with a failed one. */
  const underEnding = async (flow: Flow): Promise<never> => {
    await flow.ending;
    const fence = native.loginFence(flow.id);
    if (fence !== null) throw fence.cleanup;
    throw refused(INPUT_OVERTAKEN.message, { error: INPUT_OVERTAKEN });
  };

  return Object.freeze({
    attempts,
    owning,
    result,
    recoverAttempt,
    endingFailure,
    endAttempt,
    /** A new attempt's flow, before its reader starts. */
    create: (): Flow => ({ id: globalThis.crypto.randomUUID(), view: null, reader: Promise.resolve(null), verifying: Promise.resolve(),
      inputs: new Set(), receipts: new Set(), ended: false, ending: null }),
    begin(flow: Flow, kind: AgentAuthenticationFlow, deadlineAt: string, methodId?: string) {
      const login = native.beginLogin({ attemptId: flow.id, flow: kind, deadlineAt, ...(methodId === undefined ? {} : { methodId }) }, {
        onOutput: async (output) => { if (output.kind === "authentication") progress(flow, output.progress); },
        stopped: () => machine.attempt(flow.id)?.terminal !== undefined,
        lost: (error) => recovery(flow.id)({ kind: "uncertain", error }),
      });
      flow.reader = login.finished.then(async (fence) => {
        await flow.verifying;
        machine.apply({ kind: "reader_ended", attemptId: flow.id, fence });
        return fence;
      });
    },
    /**
     * One typed input: its receipt's progress decides like the reader's, and the call returns without waiting for
     * the account read a completed sign-in starts; a refusal before dispatch leaves nothing owned; a `failed` receipt ends
     * the attempt natively, which decides it failed; anything else is the attempt's fence.
     */
    async send(flow: Flow, data: AgentAuthenticationInput): Promise<AgentHostAuthenticationState> {
      machine.apply({ kind: "input_sent", attemptId: flow.id });
      const receipt = native.respondLogin(flow.id, data, recovery(flow.id), relay(flow));
      flow.receipts.add(receipt);
      let outcome: Awaited<typeof receipt> | undefined;
      try {
        outcome = await receipt;
      } finally {
        flow.receipts.delete(receipt);
        machine.apply({ kind: "input_receipt", attemptId: flow.id,
          uncertain: (outcome === undefined || outcome.kind === "uncertain") && native.loginFence(flow.id) !== null });
      }
      if (flow.ended) return underEnding(flow);
      if (outcome.kind === "settled") return result(flow);
      const failure = failureOf(outcome) ?? { error: undefined };
      if (outcome.kind === "refused" && outcome.reason === "before_dispatch") throw refused("The sign-in no longer accepts input.", failure);
      const fenced = () => { const fence = native.loginFence(flow.id); if (fence !== null) throw fence.cleanup; };
      if (outcome.kind === "uncertain") {
        fenced();
        throw refused("The sign-in ended before the harness confirmed the input.", failure);
      }
      const ended = await endAttempt(flow, { phase: "failed", message: INPUT_REFUSED, failure }, "other");
      fenced();
      if (ended.kind !== "settled") throw endingFailure(flow, ended);
      throw refused(INPUT_REFUSED, failure);
    },
  });
}

export type LoginAttempts = ReturnType<typeof createLoginAttempts>;
