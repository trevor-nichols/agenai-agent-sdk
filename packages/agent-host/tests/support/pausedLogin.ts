// ------------------------------------------------------------------------------------------------
//                pausedLogin.ts - The fake's login port with every native step held on a latch
// ------------------------------------------------------------------------------------------------

import { createAgentAuthenticationOutput, createAgentLifecycleOutput, type AgentProviderAuthentication } from "@agen-ai/agent-runtime";

import type { PausedCore } from "./pausedCore.js";
import { harnessWork, type LoginState } from "./pausedHarness.js";
import { whenAborted, type PairGates } from "./pausedPairs.js";

type SupportedAuthentication = Extract<AgentProviderAuthentication, { kind: "supported" }>;
/** The contract's releases for an attempt's pending calls: its login iterator ended, or a definitive cancel finished. */
function attemptReleases() {
  const ended = new Map<string, PromiseWithResolvers<void>>();
  const canceled = new Map<string, PromiseWithResolvers<void>>();
  const of = (map: Map<string, PromiseWithResolvers<void>>, id: string) => {
    let release = map.get(id);
    if (release === undefined) map.set(id, release = Promise.withResolvers<void>());
    return release;
  };
  return { ended: (id: string) => of(ended, id), canceled: (id: string) => of(canceled, id) };
}

export function pausedAuthentication(core: PausedCore, state: LoginState, index: number, owner: () => unknown,
  authentication: SupportedAuthentication, pairs: PairGates): SupportedAuthentication {
  const { hold, failure, thrown } = core;
  const { loginsLive, leaked, signOutsLive, userCodes } = state;
  const work = harnessWork(core, state);
  const releases = attemptReleases();
  /** Attempts a finished cancel ended: that ends their native login, so nothing failing after it leaves the login live. */
  const finished = new Set<string>();
  const openingNow = () => core.pending.some((latch) => latch.instance === index && (latch.kind === "open" || latch.kind === "resume"))
    || [...state.openingsLive].some((key) => key.startsWith(`${index}:`));
  const leak = (attemptId: string, uncertain: boolean) => {
    if (finished.has(attemptId)) return void loginsLive.delete(attemptId);
    leaked.add(attemptId);
    work.begin("login", index, attemptId, uncertain);
    if (uncertain) state.uncertain.push({ kind: "login", instance: index, at: core.now() });
  };
  const confirmation = (attemptId: string) => {
    let confirmed = state.confirmations.get(attemptId);
    if (confirmed === undefined) state.confirmations.set(attemptId, confirmed = Promise.withResolvers<void>());
    return confirmed;
  };
  const unlock = (attemptId: string) => {
    if (!state.locks.delete(attemptId)) return;
    for (const waiter of state.lockWaiters.filter((candidate) => ![...state.locks.values()].includes(candidate.instance))) {
      state.lockWaiters.splice(state.lockWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  };
  /** A pull past a terminal output or the tail's lifecycle item: the generator waits on the host while suspended. */
  const offer = (attemptId: string) => { state.suspended.add(attemptId); };
  const resumed = (attemptId: string) => { state.suspended.delete(attemptId); };
  const signingOut = (uncertain: boolean) => {
    if (!signOutsLive.has(index)) state.uncertain.push({ kind: "sign_out", instance: index, at: core.now() });
    signOutsLive.add(index);
    work.begin("sign_out", index, "instance", uncertain);
  };
  return { ...authentication,
    /** After its terminal output the login program yields a lifecycle item, then cleans up; a reader that stops early skips that tail. */
    async *start(input) {
      const id = input.attemptId;
      const aborted = whenAborted(input.signal);
      void aborted.then(() => pairs.dispatched("abort", id));
      const locking = (state.started.attempts += 1) % 2 === 0;
      const lock = () => { if (locking) state.locks.set(id, index); };
      loginsLive.set(id, index);
      if (openingNow()) state.loginsDuringOpen.push(owner());
      const cleanup = async () => {
        if (input.flow === "device_code") await core.whenIdle(index);
        try {
          if (await hold("login_cleanup", id, index) !== "succeed") {
            leak(id, true);
            throw thrown("login_cleanup", id);
          }
          loginsLive.delete(id);
        } finally {
          unlock(id);
        }
      };
      let phase: "running" | "owned" | "tail" | "done" = "running";
      try {
        const outcome = await hold("login", id, index);
        if (outcome === "fail_owned") {
          phase = "owned";
          leak(id, true);
          throw thrown("login", id);
        }
        if (outcome === "fail") {
          lock();
          offer(id);
          yield createAgentAuthenticationOutput({ attemptId: id, status: "failed", occurredAt: new Date().toISOString(), error: failure("login", id) });
          resumed(id);
          pairs.dispatched("login", id);
        } else {
          for await (const output of authentication.start(input)) {
            const interaction = output.kind === "authentication" ? output.progress.interaction : undefined;
            if (interaction?.kind === "device_code") userCodes.set(id, interaction.userCode);
            if (interaction?.kind === "terminal") userCodes.set(id, /code (\S+) to/u.exec(interaction.output)![1]!);
            const terminal = output.kind === "authentication" && output.progress.status !== "awaiting_user";
            if (terminal) {
              lock();
              offer(id);
            }
            yield output;
            resumed(id);
            pairs.dispatched("login", id);
          }
        }
        phase = "tail";
        offer(id);
        yield createAgentLifecycleOutput({ type: "process.ready", occurredAt: new Date().toISOString(), message: "The login program is cleaning up." });
        resumed(id);
        pairs.dispatched("login", id);
        await pairs.gate("login", id, aborted);
        await cleanup();
        phase = "done";
      } finally {
        try {
          resumed(id);
          if (phase !== "running") unlock(id);
          if (phase === "tail" && !leaked.has(id)) leak(id, false);
          else if (phase === "running" && leaked.has(id)) await confirmation(id).promise;
          else if (phase === "running") await cleanup();
        } finally {
          state.readersEnded.add(id);
          releases.ended(id).resolve();
        }
      }
    },
    /**
     * The harness takes the right code when it is dispatched; only the receipt waits, and every other one waits, ignoring
     * its abort, for a finished cancel. A receipt that is not a completion (a throw, an abort, `accepted`) leaves the input
     * live until a finished cancel dispatched after it. Any other input waits for its receipt, and a refused one never
     * reaches the harness.
     */
    async respond(input) {
      const id = input.attemptId;
      const at = core.now();
      pairs.dispatched("input", id);
      await pairs.gate("input", id, releases.canceled(id).promise);
      if ((state.coveredAt.get(id) ?? -1) > at) return { status: "failed", error: failure("respond", id) };
      if (userCodes.get(id) !== input.input.data.trim()) {
        if (await hold("respond", id, index) !== "succeed") return { status: "failed", error: failure("respond", id) };
        return authentication.respond!(input);
      }
      await authentication.respond!(input);
      if ((state.started.inputs += 1) % 2 === 0) {
        await new Promise<void>((resolve) => { state.inputWaiters.push({ attemptId: id, instance: index, at, resolve }); });
        return { status: "failed", error: failure("respond", id) };
      }
      const outlive = () => {
        if ((state.coveredAt.get(id) ?? -1) > at) return;
        state.inputsLive.set(id, index);
        state.inputsAt.set(id, Math.max(at, state.inputsAt.get(id) ?? at));
        work.begin("login", index, id, true);
      };
      let outcome: Awaited<ReturnType<typeof hold>>;
      try {
        outcome = await hold("respond", id, index, input.signal);
      } catch (error) {
        outlive();
        throw error;
      }
      if (outcome === "succeed") return { status: "completed" };
      outlive();
      if (outcome === "fail") throw thrown("respond", id);
      return { status: "accepted" };
    },
    /** A cancel that does not finish (`failed`, `accepted`) leaves a live attempt live until a finished cancel. */
    async cancel(input) {
      const id = input.attemptId;
      pairs.dispatched("cancel", id);
      if (!state.readersEnded.has(id)) state.cancelsBesideReader.add(id);
      const at = core.now();
      const recovering = leaked.has(id);
      const attempted = work.attempt("login", index, id, owner());
      let outcome: Awaited<ReturnType<typeof hold>>;
      try {
        await pairs.gate("cancel", id, releases.ended(id).promise);
        outcome = await hold("cancel", id, index, input.signal);
      } catch (error) {
        if (recovering) state.abortedRecoveries.push(owner());
        throw error;
      } finally {
        attempted();
      }
      if (outcome !== "succeed") {
        if (loginsLive.has(id) && !leaked.has(id)) leak(id, outcome === "fail_owned");
        return outcome === "fail" ? { status: "failed", error: failure("cancel", id) } : { status: "accepted" };
      }
      const result = await authentication.cancel(input);
      finished.add(id);
      releases.canceled(id).resolve();
      state.coveredAt.set(id, Math.max(at, state.coveredAt.get(id) ?? at));
      for (const waiter of state.inputWaiters.filter((candidate) => candidate.attemptId === id && candidate.at < at)) {
        state.inputWaiters.splice(state.inputWaiters.indexOf(waiter), 1);
        waiter.resolve();
      }
      if ((state.inputsAt.get(id) ?? Infinity) < at && state.inputsLive.delete(id)) {
        state.inputsAt.delete(id);
        if (!leaked.has(id)) work.end("login", index, id);
      }
      if (leaked.delete(id)) {
        loginsLive.delete(id);
        work.end("login", index, id);
        confirmation(id).resolve();
      }
      return result;
    },
    /**
     * `accepted` leaves the harness signing out, a `failed` confirmation leaves it so, and a sign-out the harness started
     * keeps running after it throws on the caller's abort; a later finished sign-out ends it.
     */
    async signOut(input) {
      const confirming = signOutsLive.has(index);
      const attempted = work.attempt("sign_out", index, "instance", owner());
      let outcome: Awaited<ReturnType<typeof hold>>;
      try {
        outcome = await hold("sign_out", "instance", index, input?.signal);
      } catch (error) {
        if (confirming) state.abortedRecoveries.push(owner());
        else signingOut(true);
        throw error;
      } finally {
        attempted();
      }
      if (outcome === "fail") return { status: "failed", error: failure("sign_out", "instance") };
      if (outcome === "fail_owned") {
        signingOut(true);
        return { status: "accepted" };
      }
      const result = await authentication.signOut!(input);
      signOutsLive.delete(index);
      work.end("sign_out", index, "instance");
      return result;
    },
  };
}
