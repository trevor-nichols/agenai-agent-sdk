// ------------------------------------------------------------------------------------------------
//                login.ts - The harness login port's native calls and the sign-in fences they leave - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationFlow } from "@agen-ai/agent-protocol";
import type {
  AgentAuthenticationInput,
  AgentAuthenticationProgress,
  AgentProviderAuthentication,
  AgentProviderAuthenticationMethod,
  AgentProviderOperationResult,
  AgentProviderOutput,
} from "@agen-ai/agent-runtime";

import { hostError } from "../errors.js";
import { providerFailure } from "../failures.js";
import type { Admission, Fence, InstanceLedger, NativeEntry } from "../ledger.js";
import { refused, settled, uncertain, type Outcome } from "../outcome.js";
import { callNative, startNative } from "./calls.js";
import { forCaller, isOwnAbort, untilAborted, type LoginReader, type Recovery } from "./contracts.js";
import { dispatched } from "./endings.js";

type CancelReason = "user_requested" | "timeout" | "shutdown" | "other";
/** How a receipt settled. */
export interface LoginReceipt {
  readonly status: "completed" | "canceled";
}
/**
 * Receives the sign-in progress the runtime validated on a receipt, whatever the receipt's status, before its outcome
 * returns: a sign-in's own outcome may come back on a refused or unsettled receipt too.
 */
export type LoginProgress = (progress: readonly AgentAuthenticationProgress[]) => void;
/** `before_dispatch`: the runtime refused typed input before it handed it to the harness, so the harness holds none of it. */
export type InputRefusal = "before_dispatch" | undefined;

const progressOf = (outputs: readonly AgentProviderOutput[] = []) => outputs.flatMap((output) => output.kind === "authentication" ? [output.progress] : []);
/** `done` statuses settle the effect; a `failed` (or `canceled`) receipt refuses it; `accepted` and a throw leave it uncertain. */
const classify = (result: AgentProviderOperationResult, done: readonly LoginReceipt["status"][], message: string): Outcome<LoginReceipt, InputRefusal> =>
  done.some((status) => status === result.status) ? settled({ status: result.status as LoginReceipt["status"] })
    : result.status === "failed" || result.status === "canceled" ? refused(providerFailure(result.error, message)) : uncertain();
/** Cancel and sign-out pass no dispatch observer, so their refusals carry no reason. */
const withoutReason = (outcome: Outcome<LoginReceipt, InputRefusal>): Outcome<LoginReceipt> =>
  outcome.kind === "refused" ? refused(outcome.error) : outcome;
const signOutUnsettled = () => hostError("agent_host_authentication_unsettled",
  "The harness accepted the sign-out but has not confirmed it finished.");

/**
 * A login attempt's reader is owned until its iterator ends. A cancel that does not end the attempt definitively
 * (`accepted`, `failed`, a throw) leaves the attempt fenced, whatever its reader does next, until a later `canceled` or
 * `completed` receipt. Typed input the harness did not confirm stays owned by the attempt, whatever its reader does,
 * until a definitive cancel; the host ends a flow before it cancels it, so every input precedes its attempt's cancels.
 * A sign-out the harness accepted stays fenced until a `completed` one;
 * confirming an existing fence is `teardown`, which disposal joins and never aborts.
 */
export function nativeLogin(ledger: InstanceLedger, login: AgentProviderAuthentication, instanceId: string) {
  const loginFences = new Map<string, Fence>();
  /** The attempts a definitive cancel has ended: that settles every input they took and every later end of their reader. */
  const ended = new Set<string>();
  /** Every live login reader's abort, past its terminal progress too: a teardown aborts the attempt as it cancels it. */
  const readers = new Map<string, (reason: unknown) => void>();
  /** When each attempt's reader ends: a definitive cancel still joins it, and so does a retry of the fence that cancel cleared. */
  const readerEnds = new Map<string, Promise<unknown>>();
  const loginEnded = () => new DOMException("The login attempt ended.", "AbortError");
  let signOutFence: Fence | null = null;
  const requireLogin = () => {
    if (login.kind !== "supported") throw new TypeError(`Instance ${instanceId} offers no harness login.`);
    return login;
  };
  const loginFence = (attemptId: string) => {
    const fence = loginFences.get(attemptId);
    return fence?.live() === true ? fence : null;
  };
  /** The attempt's fence, or `entry` as its new fence; an attempt holds one fence, which a definitive cancel clears. */
  const fenceAttempt = (attemptId: string, entry: NativeEntry, recovery: Recovery) => {
    if (loginFence(attemptId) !== null) return entry.done();
    loginFences.set(attemptId, entry.fence("sign_in", recovery.errors, recovery.retry));
  };
  /** A rejection before `reached` reports the runtime's dispatch is refused: nothing reached the harness. */
  const command = async (admission: Admission, done: readonly LoginReceipt["status"][], message: string,
    invoke: (signal: AbortSignal) => AgentProviderOperationResult | PromiseLike<AgentProviderOperationResult>,
    observe: Readonly<{ reached?: () => boolean; progress?: LoginProgress }> = {})
    : Promise<Readonly<{ entry: NativeEntry; outcome: Outcome<LoginReceipt, InputRefusal> }>> => {
    const { entry, result } = startNative(ledger, "command", admission, invoke);
    let receipt: AgentProviderOperationResult;
    try {
      receipt = await result;
    } catch (error) {
      if (observe.reached !== undefined && !observe.reached()) {
        return { entry, outcome: refused(providerFailure(error, "The sign-in input was refused before it reached the harness."), "before_dispatch") };
      }
      return { entry, outcome: uncertain(providerFailure(error, message)) };
    }
    const progress = progressOf(receipt.outputs);
    if (progress.length > 0) observe.progress?.(progress);
    return { entry, outcome: classify(receipt, done, message) };
  };

  return Object.freeze({
    async listLoginMethods(caller?: AbortSignal): Promise<readonly AgentProviderAuthenticationMethod[] | undefined> {
      if (login.kind !== "supported" || login.listMethods === undefined) return undefined;
      const list = login.listMethods;
      const result = callNative(ledger, "read", "work", (signal) => list.call(login, { signal }), caller);
      return forCaller(caller, "The harness could not list its login methods.", untilAborted(result, caller));
    },
    signIn: login.kind !== "supported" ? null : Object.freeze({ respond: login.respond !== undefined, signOut: login.signOut !== undefined }),

    /**
     * Reads an attempt until its iterator ends, ignoring outputs after its terminal one, so the harness's cleanup tail
     * runs. A throw other than the host's own abort leaves the login possibly live, and the entry becomes its fence,
     * unless a definitive cancel already ended the attempt: then the throw is only its reader's cleanup ending.
     */
    beginLogin(start: Readonly<{ attemptId: string; flow: AgentAuthenticationFlow; methodId?: string; deadlineAt: string }>, reader: LoginReader)
      : Readonly<{ abort: (reason: unknown) => void; finished: Promise<Fence | null> }> {
      const port = requireLogin();
      const entry = ledger.start("login", "admitted");
      readers.set(start.attemptId, entry.abort);
      const finished: Promise<Fence | null> = (async (): Promise<Fence | null> => {
        try {
          const outputs = port.start({ ...start, signal: entry.signal });
          entry.started();
          for await (const output of outputs) if (!reader.stopped()) await reader.onOutput(output);
        } catch (error) {
          if (!isOwnAbort(entry.signal, error) && !ended.has(start.attemptId) && loginFence(start.attemptId) === null) {
            const { errors, retry } = reader.lost(providerFailure(error, "The harness login failed."));
            loginFences.set(start.attemptId, entry.fence("sign_in", errors, retry));
          }
        }
        entry.done();
        readers.delete(start.attemptId);
        return loginFence(start.attemptId);
      })();
      readerEnds.set(start.attemptId, finished);
      void finished.finally(() => readerEnds.delete(start.attemptId));
      return Object.freeze({ abort: entry.abort, finished });
    },
    /**
     * The cancel is dispatched and the attempt's reader aborted in the same tick, then both are joined: a harness may finish
     * its cancel only once its login's cleanup ran on that abort. Only a `canceled` or `completed` receipt settles the
     * attempt, and every input it took; any other outcome becomes, or keeps, its fence.
     */
    async cancelLogin(attemptId: string, reason: CancelReason, recovery: (outcome: Outcome<unknown>) => Recovery, progress?: LoginProgress)
      : Promise<Outcome<LoginReceipt>> {
      const port = requireLogin();
      const canceling = command("teardown", ["canceled", "completed"], "The harness could not cancel the sign-in.",
        (signal) => port.cancel({ attemptId, reason, signal }), { progress });
      readers.get(attemptId)?.(loginEnded());
      const { entry, outcome: receipt } = await canceling;
      const outcome = withoutReason(receipt);
      if (outcome.kind !== "settled") {
        fenceAttempt(attemptId, entry, recovery(outcome));
        return outcome;
      }
      entry.done();
      ended.add(attemptId);
      loginFence(attemptId)?.clear(readerEnds.get(attemptId));
      loginFences.delete(attemptId);
      return outcome;
    },
    /**
     * Only a `completed` receipt settles an input. `accepted`, or a throw after the runtime handed the input to the harness,
     * leaves it uncertain: it becomes, or joins, the attempt's fence, which only a definitive cancel clears; the input is
     * never sent again. A throw before that dispatch is refused, and an uncertain input whose attempt a definitive cancel
     * already ended is settled by that cancel.
     */
    async respondLogin(attemptId: string, input: AgentAuthenticationInput, recovery: (outcome: Outcome<unknown>) => Recovery,
      progress?: LoginProgress): Promise<Outcome<LoginReceipt, InputRefusal>> {
      const port = requireLogin();
      const dispatch = dispatched();
      const { entry, outcome } = await command("work", ["completed"], "The harness could not take the sign-in input.",
        (signal) => port.respond!({ attemptId, input, signal, onProviderExecutionStarted: dispatch.observe }), { reached: dispatch.reached, progress });
      if (outcome.kind !== "uncertain" || ended.has(attemptId)) {
        entry.done();
        return outcome;
      }
      fenceAttempt(attemptId, entry, recovery(outcome));
      return outcome;
    },
    /**
     * A sign-out the harness may still be running (`accepted`, or a throw after dispatch, as on the caller's abort) becomes
     * a fence unless one is live; only a `completed` receipt clears it. Confirming an existing fence is `teardown`, and a
     * confirmation that comes back unsettled after another cleared the fence fences again.
     */
    async signOut(retry: () => Promise<void>): Promise<Outcome<LoginReceipt>> {
      const port = requireLogin();
      const confirming = signOutFence?.live() === true;
      const { entry, outcome: receipt } = await command(confirming ? "teardown" : "work", ["completed"], "The harness could not sign out.",
        (signal) => port.signOut!({ signal }));
      const outcome = withoutReason(receipt);
      if (outcome.kind === "settled") {
        entry.done();
        signOutFence?.clear();
        signOutFence = null;
      } else if (outcome.kind === "refused" || signOutFence?.live() === true) entry.done();
      else signOutFence = entry.fence("sign_in", [signOutUnsettled()], retry);
      return outcome;
    },
    signingOut: () => signOutFence?.live() === true ? signOutFence : null,
    loginFence,
    loginFences: () => [...loginFences.keys()].flatMap((attemptId) => loginFence(attemptId) === null ? [] : [attemptId]),
    /** Aborts every live login reader, past its terminal progress too: disposal's teardown for a login that waits on its abort. */
    abortLogins: () => { for (const abort of [...readers.values()]) abort(loginEnded()); },
    /** Aborts one ended attempt's reader before the host joins it: a login may finish its cleanup only on that abort. */
    abortLogin: (attemptId: string) => readers.get(attemptId)?.(loginEnded()),
  });
}
