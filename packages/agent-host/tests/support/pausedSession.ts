// ------------------------------------------------------------------------------------------------
//                pausedSession.ts - One paused native session: its turns, requests, controls and close
// ------------------------------------------------------------------------------------------------

import { createAgentEventOutput, type AgentProviderOutput, type AgentProviderSession } from "@agen-ai/agent-runtime";

import type { LatchOutcome, PausedCore } from "./pausedCore.js";
import type { harnessWork } from "./pausedHarness.js";
import type { PairGates } from "./pausedPairs.js";

/** Native state every paused session shares with its provider and the census. */
export function createSessionState() {
  const closeStarts = new Map<string, PromiseWithResolvers<void>>();
  const closedOk = new Map<string, PromiseWithResolvers<void>>();
  const latest = (map: Map<string, PromiseWithResolvers<void>>, key: string) => {
    let started = map.get(key);
    if (started === undefined) map.set(key, started = Promise.withResolvers<void>());
    return started;
  };
  return {
    requests: new Map<string, Readonly<{ sessionId: string; instance: number; owner: unknown }>>(),
    refusedCancels: new Set<unknown>(),
    /** Resolvers that ignore their abort and settle only once their session's native close starts, and how many deadlines each outlived. */
    closeBound: [] as { readonly instance: number; readonly sessionId: string; readonly disposition: string; readonly since: number; ticks: number;
      waiting: boolean }[],
    /** Native interruptions and closes as they start: a turn's teardown reaches the harness through one of them. */
    endings: [] as { readonly instance: number; readonly sessionId: string; readonly at: number }[],
    /** Native turns still producing output, and the interrupt calls the harness only accepted. */
    turnsLive: new Map<string, number>(),
    acceptedInterrupts: new Set<unknown>(),
    resolutions: { count: 0 },
    closeStart: (key: string) => latest(closeStarts, key),
    takeCloseStart: (key: string) => { latest(closeStarts, key).resolve(); closeStarts.delete(key); },
    /** Settles once a close of the session succeeds: the contract's release for every call still pending on it. */
    closedOk: (key: string) => latest(closedOk, key),
    /** A new native session under the key starts open. */
    renew: (key: string) => { closedOk.delete(key); },
  };
}

export type SessionState = ReturnType<typeof createSessionState>;

interface SessionContext {
  readonly core: PausedCore;
  readonly state: SessionState;
  readonly work: ReturnType<typeof harnessWork>;
  readonly pairs: PairGates;
  readonly owner: () => unknown;
  readonly closeBound: boolean;
}

export function pausedSession(context: SessionContext, instance: number, sessionId: string, inner: AgentProviderSession): AgentProviderSession {
  const { core, state, work, pairs, owner } = context;
  const { hold, live, failure, thrown } = core;
  const key = `${instance}:${sessionId}`;
  state.renew(key);
  const closed = state.closedOk(key).promise;
  let open = true;
  const settleRequests = () => {
    for (const [id, request] of state.requests) if (request.instance === instance && request.sessionId === sessionId) state.requests.delete(id);
  };
  const { interruption, steering } = inner;
  return { ...inner,
    startTurn(input) {
      const execution = inner.startTurn(input);
      const turnOwner = owner();
      const expiring = input.parts.some((part) => part.type === "text" && part.text.includes("expiring"));
      return { ...execution,
        async resolveRequest(resolveInput) {
          const { resolution } = resolveInput;
          pairs.dispatched("resolve", key);
          if (context.closeBound && (state.resolutions.count += 1) % 3 === 0) {
            const bound = { instance, sessionId, disposition: resolution.disposition, since: core.now(), ticks: 0, waiting: true };
            state.closeBound.push(bound);
            await state.closeStart(key).promise;
            bound.waiting = false;
            return { status: "rejected", requestState: "unavailable", error: failure("resolve", sessionId) };
          }
          await pairs.gate("resolve", key, closed);
          if (!open) return { status: "rejected", requestState: "unavailable", error: failure("resolve", sessionId) };
          let outcome: LatchOutcome;
          try {
            outcome = await hold("resolve", sessionId, instance, resolveInput.signal);
          } catch {
            outcome = "fail";
          }
          if (outcome !== "succeed") {
            if (outcome === "fail" && resolution.disposition === "canceled" && state.requests.has(resolution.requestId)) state.refusedCancels.add(turnOwner);
            return { status: "rejected", requestState: outcome === "fail" ? "pending" : "unavailable", error: failure("resolve", sessionId) };
          }
          const receipt = await execution.resolveRequest(resolveInput);
          if (receipt.status === "delivered") state.requests.delete(resolution.requestId);
          return receipt;
        },
        outputs: (async function* (): AsyncGenerator<AgentProviderOutput> {
          state.turnsLive.set(key, (state.turnsLive.get(key) ?? 0) + 1);
          try {
            pairs.dispatched("turn", key);
            if (await hold("turn", sessionId, instance) === "fail") throw thrown("turn", sessionId);
            for await (const output of execution.outputs) {
              const event = output.kind === "event" ? output.event : undefined;
              if (event?.type === "request.opened") {
                state.requests.set(event.payload.request.requestId, { sessionId, instance, owner: turnOwner });
                if (expiring) {
                  yield createAgentEventOutput({ ...event, payload: { request: { ...event.payload.request, expiresAt: new Date().toISOString() } } });
                  pairs.dispatched("turn", key);
                  continue;
                }
              }
              if (event?.type === "turn.completed") {
                await pairs.gate("turn", key, closed);
                if (!open) return;
                settleRequests();
                state.refusedCancels.delete(turnOwner);
              }
              yield output;
              pairs.dispatched("turn", key);
            }
          } finally {
            state.turnsLive.set(key, state.turnsLive.get(key)! - 1);
            settleRequests();
          }
        })() };
    },
    /** `accepted` takes the command without ending the turn, which only a close then ends; one released by a close reports `completed`. */
    interruption: interruption.kind !== "supported" ? interruption : { kind: "supported", async interruptTurn(input) {
      state.endings.push({ instance, sessionId, at: core.now() });
      pairs.dispatched("interrupt", key);
      await pairs.gate("interrupt", key, closed);
      if (!open) return { status: "completed" };
      const outcome = await hold("interrupt", sessionId, instance);
      if (outcome === "fail") return { status: "failed", error: failure("interrupt", sessionId) };
      if (outcome === "fail_owned") {
        state.acceptedInterrupts.add(owner());
        return { status: "accepted" };
      }
      return interruption.interruptTurn(input);
    } },
    /** `fail_owned` cannot tell whether the harness took the input, which stays live in the session until it closes. */
    steering: steering.kind !== "supported" ? steering : { kind: "supported", async steerTurn(input) {
      pairs.dispatched("steer", key);
      await pairs.gate("steer", key, closed);
      if (!open) return { status: "rejected", error: failure("steer", sessionId) };
      const outcome = await hold("steer", sessionId, instance);
      if (outcome === "fail") return { status: "rejected", error: failure("steer", sessionId) };
      if (outcome === "fail_owned") {
        work.begin("steer", instance, sessionId, true);
        return { status: "delivery_uncertain", error: failure("steer", sessionId) };
      }
      return steering.steerTurn(input);
    } },
    /** A close that fails leaves the session live until a later close succeeds. */
    async close(input) {
      state.endings.push({ instance, sessionId, at: core.now() });
      pairs.dispatched("close", key);
      state.takeCloseStart(key);
      const attempted = open ? work.attempt("session", instance, sessionId, owner()) : () => {};
      const outcome = await hold("close", sessionId, instance).finally(attempted);
      if (outcome === "fail") {
        if (open) work.begin("session", instance, sessionId, true);
        throw thrown("close", sessionId);
      }
      await inner.close(input);
      settleRequests();
      if (open) live(instance, sessionId, -1);
      work.end("session", instance, sessionId);
      work.end("steer", instance, sessionId);
      open = false;
      state.closedOk(key).resolve();
    },
  };
}
