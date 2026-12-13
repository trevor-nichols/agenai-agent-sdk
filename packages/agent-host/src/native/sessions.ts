// ------------------------------------------------------------------------------------------------
//                sessions.ts - Native sessions, turns and their controls - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentRequestResolution, AgentTurnId } from "@agen-ai/agent-protocol";
import {
  AgentProviderContractError,
  isAgentProviderSessionCleanupErrorFor,
  isAgentProviderSessionUsable,
  requireAgentCleanupComplete,
  type AgentProviderOutput,
  type AgentProviderSession,
  type AgentProviderSessionCloseReason,
  type AgentProviderStartTurnInput,
  type AgentProviderSteerTurnInput,
  type AgentRequestResolutionResult,
  type ValidatedMaterializedAgentProviderInstance,
} from "@agen-ai/agent-runtime";

import { fromProvider, providerFailure } from "../failures.js";
import type { Fence, InstanceLedger, NativeEntry } from "../ledger.js";
import { refused, settled, uncertain, type Outcome } from "../outcome.js";
import { callNative } from "./calls.js";
import type { NativeSession, NativeTurn, ResolutionRefusal, SteeringReceipt, TurnEnding } from "./contracts.js";
import { dispatched, turnEndings, type TurnReader } from "./endings.js";
import { inspect, isInstance, readString } from "../inspection.js";

const OPEN_FAILED = "The provider could not open the session.";
const TURN_FAILED = "The provider failed the turn.";
const CLOSE_FAILED = "The provider could not close the session.";
const UNUSABLE = "The provider session can no longer take work; the host closes it before it is used again.";

/**
 * Every provider call starts a ledger entry in the tick it is made, under the session's id, so the ledger alone tells
 * whether any native work or fence remains for a session. The entry ends only when the harness settled the work
 * definitively; a failure that leaves native work live replaces the entry with a fence in the same tick.
 */
export function nativeSessions(ledger: InstanceLedger, instance: ValidatedMaterializedAgentProviderInstance) {
  const { adapter } = instance;
  const providers = new WeakMap<NativeSession, AgentProviderSession>();
  /**
   * Each session's one fence: an uncertain native effect (from any control, or the runtime's own fence on the session),
   * or a close that failed. Its owner's retry is the session's close, and only a settled close clears it.
   */
  const fences = new Map<NativeSession, Fence>();
  /** Each session's one ending: a close in flight, which every later close of the session joins. */
  const endings = new Map<NativeSession, Promise<Outcome>>();
  const closed = new WeakSet<NativeSession>();
  /** Sessions whose last close failed, dispatched by the host or by the runtime as a turn's iterator returned: only its owner closes them again. */
  const failedCloses = new WeakMap<NativeSession, "host" | "runtime">();
  const failedClose = (session: NativeSession) => failedCloses.get(session) === "host" && fences.get(session)?.live() === true ? fences.get(session)!.cleanup : undefined;
  /** Turn iterators whose `return()` waits for the session's next settled close, since the runtime closes as an iterator returns. */
  const afterClose = new WeakMap<NativeSession, (() => void)[]>();
  const openings = new Map<NativeSession, NativeEntry>();
  const readers = new WeakMap<NativeSession, TurnReader>();
  /** Each session's live-session slot, returned in the tick any close of it settles, whoever closed it. */
  const slots = new WeakMap<NativeSession, () => void>();
  const providerOf = (session: NativeSession) => providers.get(session)!;
  const open = (how: "create" | "resume" | "branch", openingInput: object) => {
    if (how === "create") return adapter.createSession(openingInput as never);
    if (how === "resume" && adapter.resumption.kind === "supported") return adapter.resumption.resumeSession(openingInput as never);
    if (how === "branch" && adapter.branching.kind === "through_turn") return adapter.branching.branchSession(openingInput as never);
    throw new TypeError(`Instance ${instance.instanceId} cannot ${how} sessions.`);
  };
  const closeOrThrow = (session: NativeSession) => async () => {
    const outcome = await closeSession(session, "error");
    if (outcome.kind !== "settled") throw outcome.error;
  };
  /**
   * Fences the session for an effect whose delivery is uncertain, unless it is closed, a close of it is in flight (which
   * ends the effect, or fences the session itself if it fails) or it is already fenced.
   */
  const fenceEffect = (session: NativeSession, error: unknown) => {
    if (closed.has(session) || endings.has(session) || fences.get(session)?.live() === true) return;
    fences.set(session, ledger.fence("session", [error], closeOrThrow(session), session.sessionId));
  };
  /** Carries the runtime's own fence across the boundary: a session it can no longer use is fenced like an uncertain effect. */
  const observeUsable = (session: NativeSession) => {
    if (!closed.has(session) && !inspect(() => isAgentProviderSessionUsable(providerOf(session)), true)) fenceEffect(session, providerFailure(undefined, UNUSABLE));
  };
  /** A failed close replaces whatever fence the session held: its owner's retry is the close itself. */
  const closeFailed = (session: NativeSession, holder: NativeEntry | null, failure: unknown, owner: "session" | "opening",
    retry: () => Promise<void> = closeOrThrow(session)) => {
    const previous = fences.get(session);
    const fence = holder === null ? ledger.fence(owner, [failure], retry, session.sessionId)
      : holder.fence(owner, [failure], retry, session.sessionId);
    fences.set(session, fence);
    failedCloses.set(session, holder === null ? "runtime" : "host");
    if (previous !== fence) previous?.clear();
  };

  /**
   * A session has one ending: a close in flight is joined by every later close, so no second close is dispatched beside
   * it; once one succeeds, the session is closed and no failure fences it again. A close that throws leaves the session
   * live as far as the host knows: the session's fence, or, for an opening the host never installed, an `opening` fence on
   * its id that keeps logins out like the opening itself. An uninstalled opening's own entry becomes that fence in the
   * same tick, so logins stay out from the native open until the close settles. A close the runtime returns with work
   * still owed has not proved the session closed, so it takes the failed close's path and its owner's retry closes again.
   */
  const closeSession = (session: NativeSession, reason: AgentProviderSessionCloseReason, owner: "session" | "opening" = "session")
    : Promise<Outcome> => {
    if (closed.has(session)) return Promise.resolve(settled());
    const running = endings.get(session);
    if (running !== undefined) return running;
    turns.escalate(session);
    const ending = (async (): Promise<Outcome> => {
      const entry = ledger.start("close", "teardown", undefined, session.sessionId);
      try {
        requireAgentCleanupComplete(await providerOf(session).close({ reason, signal: entry.signal }));
      } catch (error) {
        const failure = providerFailure(error, CLOSE_FAILED);
        const holder = openings.get(session) ?? entry;
        openings.delete(session);
        if (holder !== entry) entry.done();
        if (closed.has(session)) holder.done();
        else closeFailed(session, holder, failure, owner, async () => {
          const outcome = await closeSession(session, reason, owner);
          if (outcome.kind !== "settled") throw outcome.error;
        });
        return uncertain(failure);
      }
      closed.add(session);
      failedCloses.delete(session);
      for (const resume of afterClose.get(session) ?? []) resume();
      entry.done();
      slots.get(session)?.();
      installed(session);
      fences.get(session)?.clear();
      fences.delete(session);
      return settled();
    })().finally(() => endings.delete(session));
    endings.set(session, ending);
    return ending;
  };
  /** Ends an opening's entry once the host installed its session, or its rollback closed it. */
  const installed = (session: NativeSession) => {
    openings.get(session)?.done();
    openings.delete(session);
  };
  /** A turn's ending closes the session, joining a close in flight; after a failed close it returns that close's owner instead. */
  const closeTurn = async (session: NativeSession): Promise<Outcome<TurnEnding>> => {
    const fence = fences.get(session);
    if (!endings.has(session) && failedCloses.has(session) && fence?.live() === true) return uncertain(fence.cleanup);
    const closing = await closeSession(session, "error");
    return closing.kind === "settled" ? settled<TurnEnding>("closed") : uncertain(fences.get(session)?.cleanup ?? closing.error);
  };
  const sessionEnding = (session: NativeSession): Promise<Outcome<TurnEnding>> | undefined => {
    if (closed.has(session)) return Promise.resolve(settled<TurnEnding>("closed"));
    return endings.has(session) || failedCloses.has(session) ? closeTurn(session) : undefined;
  };
  const turns = turnEndings({ ledger, instanceId: instance.instanceId, providerOf, reader: (session) => readers.get(session), closeTurn,
    sessionEnding, fence: (session, error) => { fenceEffect(session, error); observeUsable(session); } });
  const resolutionOutcome = (result: AgentRequestResolutionResult): Outcome<undefined, ResolutionRefusal> => {
    if (result.status === "delivered") return settled();
    const failure = providerFailure(result.error, "The harness did not take the request's resolution.");
    return result.status === "rejected" ? refused(failure, result.requestState) : uncertain(failure);
  };

  return Object.freeze({
    /**
     * `admit` runs in the tick the opening's entry starts, so no login and no disposal begins between them. The entry
     * outlives the native open: it ends when the host installs the session (`installed`) or its rollback close settles.
     */
    async openSession(how: "create" | "resume" | "branch", openingInput: Readonly<{ sessionId: string }>, admit: () => void,
      release: () => void): Promise<NativeSession> {
      const entry = ledger.start("open", "admitted", undefined, openingInput.sessionId);
      try { admit(); } catch (error) { entry.done(); throw error; }
      try {
        const provider = await open(how, openingInput);
        const session = Object.freeze({ sessionId: openingInput.sessionId, interrupts: provider.interruption.kind === "supported",
          steers: provider.steering.kind === "supported" });
        providers.set(session, provider);
        slots.set(session, release);
        openings.set(session, entry);
        return session;
      } catch (error) {
        if (!inspect(() => isAgentProviderSessionCleanupErrorFor(error, openingInput as never), false)) {
          entry.done();
          throw providerFailure(error, OPEN_FAILED);
        }
        const cleanup = error as { retryCleanup: () => Promise<void> };
        throw entry.fence("opening", [providerFailure(error, OPEN_FAILED)], () => fromProvider("The provider could not clean up the session.",
          () => callNative(ledger, "close", "teardown", () => cleanup.retryCleanup())), openingInput.sessionId).cleanup;
      }
    },
    closeSession,
    installed,
    /** Whether the native session is still open: a closed one is never handed out again until the host parks or closes its handle. */
    isOpen: (session: NativeSession) => !closed.has(session),
    /** Whether the session holds its fence: an uncertain effect or a failed close, which only a settled close clears. */
    fenced: (session: NativeSession) => fences.get(session)?.live() === true,
    /** The cleanup owner of a close the host dispatched that failed and is not yet recovered: only an owner's retry closes again. */
    failedClose,
    /** The turn has an ending an interruption joins: the session closed, its close in flight or failed, a turn ending in flight, or a terminal read. */
    ending: (session: NativeSession) => closed.has(session) || endings.has(session) || failedCloses.has(session) || turns.ending(session)
      || readers.get(session)?.terminal === true,

    beginTurn(session: NativeSession, input: AgentProviderStartTurnInput): NativeTurn {
      const entry = ledger.start("turn", "admitted", undefined, session.sessionId);
      const reader: TurnReader = { ended: false, completed: false, terminal: false, waiters: new Set() };
      const finish = (completed: boolean) => {
        entry.done();
        if (reader.ended) return;
        reader.ended = true;
        reader.completed = completed;
        for (const waiter of [...reader.waiters]) waiter();
      };
      let execution: ReturnType<AgentProviderSession["startTurn"]>;
      let iterator: AsyncIterator<AgentProviderOutput>;
      const entered = dispatched();
      try {
        execution = providerOf(session).startTurn({ ...input, onProviderExecutionStarted: entered.observe });
        iterator = execution.outputs[Symbol.asyncIterator]();
      } catch (error) {
        entry.done();
        throw providerFailure(error, TURN_FAILED);
      }
      readers.set(session, reader);
      return Object.freeze({
        /** A rejected read keeps the entry until `stop` has joined the iterator's own cleanup. */
        async next() {
          try {
            const next = await iterator.next();
            if (next.done) {
              observeUsable(session);
              finish(true);
            } else if (next.value.kind === "event" && next.value.event.type === "turn.completed") reader.terminal = true;
            return next;
          } catch (error) {
            observeUsable(session);
            throw providerFailure(error, TURN_FAILED);
          }
        },
        /**
         * The runtime closes an entered turn's session natively when its iterator returns, and returns the iterator at once
         * with that close still running, so the host joins that same close in the tick `return()` starts it: a close that
         * fails or owes work is the session's close failing, and becomes the session's fence, whose retry is the close, in
         * the same tick. Once a close settled, a rejection is only the iterator's own cleanup ending and leaves nothing
         * owned. A close in flight is the session's ending, so the turn waits for it; after a failed close the host
         * dispatched, only its owner's retry closes again: the turn returns that owner, and `return()` waits for that close.
         */
        async stop(): Promise<Outcome> {
          await endings.get(session);
          const owner = failedClose(session);
          if (owner !== undefined) {
            void new Promise<void>((resume) => afterClose.set(session, [...afterClose.get(session) ?? [], resume]))
              .then(() => iterator.return?.()).catch(() => undefined).finally(() => finish(false));
            return uncertain(owner);
          }
          let outcome: Outcome = settled();
          try {
            const returned = iterator.return?.();
            const joined = entered.reached() && !closed.has(session) ? providerOf(session).close({ reason: "error" }) : undefined;
            await returned;
            if (joined !== undefined) requireAgentCleanupComplete(await joined);
          } catch (error) {
            if (!closed.has(session)) {
              const failure = providerFailure(error, CLOSE_FAILED);
              closeFailed(session, null, failure, "session");
              outcome = uncertain(fences.get(session)?.cleanup ?? failure);
            }
          }
          finish(false);
          return outcome;
        },
        resolve(resolution: AgentRequestResolution) {
          const dispatch = ledger.start("dispatch", "work", undefined, session.sessionId);
          let receipt: Promise<AgentRequestResolutionResult>;
          try { receipt = execution.resolveRequest({ resolution, signal: dispatch.signal }); } catch (error) { receipt = Promise.reject(error); }
          dispatch.started();
          void receipt.then(dispatch.done, dispatch.done);
          const outcome = receipt.then(resolutionOutcome, (error: unknown): Outcome<undefined, ResolutionRefusal> =>
            isInstance(error, AgentProviderContractError) && readString(error, "code") === "request_resolution_mismatch"
              ? refused(providerFailure(error, "The request no longer belongs to this turn."), "mismatch")
              : uncertain(providerFailure(error, "The provider could not resolve the request."))).then((settledOutcome) => {
            if (settledOutcome.kind === "uncertain") fenceEffect(session, settledOutcome.error);
            observeUsable(session);
            return settledOutcome;
          });
          return Object.freeze({ outcome, abort: dispatch.abort });
        },
      });
    },
    endTurn: turns.endTurn,
    /**
     * `delivered` settles a steering input; `accepted` returns a dispatch receipt whose input the turn still owns and may
     * still show in native output; `rejected`, or a throw before the runtime handed it to the provider, refuses it;
     * `delivery_uncertain` or a throw after that dispatch leaves it uncertain, and its effect then fences the session,
     * before the result returns, until a definitive close. A request resolution fences the session the same way.
     */
    async steer(session: NativeSession, turnId: AgentTurnId, parts: AgentProviderSteerTurnInput["parts"]): Promise<SteeringReceipt> {
      const steering = providerOf(session).steering;
      if (steering.kind !== "supported") throw new TypeError(`Instance ${instance.instanceId} cannot steer a turn.`);
      const dispatch = dispatched();
      let outcome: Outcome;
      try {
        const receipt = await callNative(ledger, "control", "work",
          (signal) => steering.steerTurn({ turnId, parts, signal, onProviderExecutionStarted: dispatch.observe }), undefined, session.sessionId);
        if (receipt.status === "accepted") return Object.freeze({ kind: "dispatched" });
        if (receipt.status === "delivered") return settled();
        const failure = providerFailure(receipt.error, "The harness did not accept the steering input.");
        outcome = receipt.status === "rejected" ? refused(failure) : uncertain(failure);
      } catch (error) {
        outcome = dispatch.reached() ? uncertain(providerFailure(error, "The provider could not steer the turn."))
          : refused(providerFailure(error, "The steering input was refused before it reached the harness."));
      }
      if (outcome.kind === "uncertain") fenceEffect(session, outcome.error);
      observeUsable(session);
      return outcome;
    },
  });
}
