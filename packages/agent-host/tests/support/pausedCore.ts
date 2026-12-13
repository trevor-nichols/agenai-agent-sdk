// ------------------------------------------------------------------------------------------------
//                pausedCore.ts - Latches, liveness and failures shared by every paused provider instance
// ------------------------------------------------------------------------------------------------

import { AgentHostError } from "../../src/index.js";

export const CANARY = "sk-provider-canary-5c1f";

export type LatchKind = "open" | "open_cleanup" | "resume" | "close" | "turn" | "resolve" | "interrupt" | "steer" | "catalog"
  | "account" | "login" | "login_cleanup" | "respond" | "cancel" | "sign_out" | "record_save" | "record_ack" | "record_load" | "record_delete"
  | "dispose" | "readiness";
/**
 * `fail_owned` leaves owned native work: an opening's cleanup, an unavailable resolution, an `accepted` cancel or
 * sign-out, or a login iterator that throws before its terminal output while the native login stays live.
 */
export type LatchOutcome = "succeed" | "fail" | "fail_owned";

export interface Latch {
  readonly id: number;
  readonly kind: LatchKind;
  readonly subject: string;
  /** The materialized instance that started this native operation: 0 for the first host, 1 for the second. */
  readonly instance: number;
  /** The harness call whose async context started this native operation. */
  readonly owner: unknown;
  /** Set for a cooperative operation, which settles with an abort when its signal aborts. */
  readonly signal?: AbortSignal;
  readonly release: (outcome: LatchOutcome) => void;
}

export function createPausedCore(owner: () => unknown, latches: readonly LatchKind[]) {
  const pending: Latch[] = [];
  const nativeLive = new Map<string, number>();
  const released = new Set<number>();
  const callsAfterRelease: string[] = [];
  const idleWaiters: { readonly instance: number; readonly resolve: () => void }[] = [];
  let sequence = 0;
  /** Advances on every latch and every census step, so a rule can order events against calls. */
  let clock = 0;

  const hold = (kind: LatchKind, subject: string, instance: number, signal?: AbortSignal) => new Promise<LatchOutcome>((resolve, reject) => {
    if (released.has(instance) && !kind.startsWith("record_") && kind !== "dispose") callsAfterRelease.push(`${kind}(${subject})`);
    clock += 1;
    if (!latches.includes(kind)) return resolve("succeed");
    if (signal?.aborted) return reject(signal.reason);
    sequence += 1;
    const remove = () => {
      pending.splice(pending.indexOf(latch), 1);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      remove();
      reject(signal!.reason);
    };
    const latch: Latch = { id: sequence, kind, subject, instance, owner: owner(), ...(signal === undefined ? {} : { signal }), release: (outcome) => {
      clock += 1;
      remove();
      resolve(outcome);
    } };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.push(latch);
  });
  const liveOn = (instance: number) => [...nativeLive].reduce((sum, [key, count]) => sum + (key.startsWith(`${instance}:`) ? count : 0), 0);
  const live = (instance: number, sessionId: string, change: 1 | -1) => {
    nativeLive.set(`${instance}:${sessionId}`, (nativeLive.get(`${instance}:${sessionId}`) ?? 0) + change);
    for (const waiter of idleWaiters.filter((candidate) => liveOn(candidate.instance) === 0)) {
      idleWaiters.splice(idleWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }
  };
  const failure = (kind: string, subject: string) => ({
    category: "provider" as const, code: `paused_${kind}_failed:${subject}`, message: `${CANARY} ${kind} ${subject}`, recovery: { kind: "retry" as const },
  });
  /**
   * A native opening throws the host's own public error class, as a provider built on the host might, and a close throws
   * an error whose `agentError` getter itself throws: inspecting a provider value can fail too.
   */
  const thrown = (kind: string, subject: string): Error => {
    if (kind === "open" || kind === "resume") {
      return Object.assign(new AgentHostError("agent_host_provider_failed", `${CANARY} ${kind} ${subject}`, { failure: failure(kind, subject) }),
        { cause: new Error(CANARY) });
    }
    const error = new Error(`${CANARY} ${kind} ${subject}`, { cause: new Error(CANARY) });
    if (kind === "close") Object.defineProperty(error, "agentError", { get() { throw new Error(`${CANARY} getter`); } });
    else Object.assign(error, { agentError: failure(kind, subject) });
    return error;
  };

  return {
    pending, nativeLive, callsAfterRelease, hold, live, liveOn, failure, thrown,
    now: () => (clock += 1),
    liveFor: (instance: number, sessionId: string) => nativeLive.get(`${instance}:${sessionId}`) ?? 0,
    liveAnywhere: (sessionId: string) => [...nativeLive].reduce((sum, [key, count]) => sum + (key.endsWith(`:${sessionId}`) ? count : 0), 0),
    /** Settles once the instance holds no live native session, as a login whose cleanup shares the harness with sessions. */
    whenIdle: (instance: number) => liveOn(instance) === 0 ? Promise.resolve()
      : new Promise<void>((resolve) => { idleWaiters.push({ instance, resolve }); }),
    release: (instance: number) => { released.add(instance); },
    released: (instance: number) => released.has(instance),
  };
}

export type PausedCore = ReturnType<typeof createPausedCore>;
