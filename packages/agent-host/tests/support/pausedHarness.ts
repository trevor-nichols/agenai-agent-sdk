// ------------------------------------------------------------------------------------------------
//                pausedHarness.ts - What the paused fake's harness still holds, and the work only a recovery ends
// ------------------------------------------------------------------------------------------------

import type { PausedCore } from "./pausedCore.js";

export type HarnessWorkKind = "opening" | "login" | "sign_out" | "session" | "steer";

/** What the harness itself still holds: live login attempts, sign-outs it accepted but has not finished, failed openings. */
export function createLoginState() {
  return {
    /** Live login attempts and the instance that started each. */
    loginsLive: new Map<string, number>(),
    /** Live attempts only the harness's finished cancel ends: their iterator failed, or a cancel did not finish them. */
    leaked: new Set<string>(),
    /** Instances whose harness accepted a sign-out it has not finished. */
    signOutsLive: new Set<number>(),
    /** `instance:sessionId` of failed openings whose native session is live until their cleanup succeeds. */
    openingsLive: new Set<string>(),
    userCodes: new Map<string, string>(),
    loginsDuringOpen: [] as unknown[],
    /** Native failures that leave work live, and when: disposal must answer each at once. */
    uncertain: [] as { readonly kind: "login" | "sign_out"; readonly instance: number; readonly at: number }[],
    /** Harness work only a native recovery ends, while it was live, and whether an uncertain outcome left it. */
    owners: [] as { readonly kind: HarnessWorkKind; readonly instance: number; readonly subject: string; readonly from: number;
      readonly uncertain: boolean; until?: number }[],
    /** Attempts whose reader ends only once the harness confirms a cancel. */
    confirmations: new Map<string, PromiseWithResolvers<void>>(),
    /** Login inputs the harness did not confirm, by attempt; only a finished cancel dispatched after the latest one ends them. */
    inputsLive: new Map<string, number>(),
    inputsAt: new Map<string, number>(),
    /** When each attempt's latest finished cancel was dispatched: it covers every input dispatched before it. */
    coveredAt: new Map<string, number>(),
    /** Inputs whose receipt ignores its abort and arrives only after a finished cancel dispatched after it. */
    inputWaiters: [] as { readonly attemptId: string; readonly instance: number; readonly at: number; readonly resolve: () => void }[],
    /** Attempts holding the harness's login lock, from their terminal output until their cleanup ends; every other attempt locks. */
    locks: new Map<string, number>(),
    started: { attempts: 0, inputs: 0 },
    /** Attempts suspended at a yield after their terminal output, waiting for the host to pull. */
    suspended: new Set<string>(),
    lockWaiters: [] as { readonly instance: number; readonly resolve: () => void }[],
    /** Account reads waiting for the login lock. */
    readsWaiting: new Set<symbol>(),
    /** Every native recovery attempt, the call whose async context made it, and while it was in flight. */
    attempts: [] as { readonly kind: HarnessWorkKind; readonly instance: number; readonly subject: string; readonly owner: unknown;
      readonly at: number; until?: number }[],
    /** Calls whose recovery of live harness work the host aborted. */
    abortedRecoveries: [] as unknown[],
    /** Attempts whose reader iterator has ended, by returning or throwing. */
    readersEnded: new Set<string>(),
    /** Attempts that had a native cancel dispatched while their reader was still live: its ending must abort that reader. */
    cancelsBesideReader: new Set<string>(),
  };
}

export type LoginState = ReturnType<typeof createLoginState>;

export function harnessWork(core: PausedCore, state: LoginState) {
  const live = (kind: HarnessWorkKind, instance: number, subject: string) => state.owners.find((work) =>
    work.kind === kind && work.instance === instance && work.subject === subject && work.until === undefined);
  return {
    begin(kind: HarnessWorkKind, instance: number, subject: string, uncertain = false) {
      if (live(kind, instance, subject) === undefined) state.owners.push({ kind, instance, subject, from: core.now(), uncertain });
    },
    end(kind: HarnessWorkKind, instance: number, subject: string) {
      const work = live(kind, instance, subject);
      if (work !== undefined) work.until = core.now();
    },
    /** Records an attempt; the returned function marks the native call settled. */
    attempt(kind: HarnessWorkKind, instance: number, subject: string, owner: unknown) {
      const attempt: (typeof state.attempts)[number] = { kind, instance, subject, owner, at: core.now() };
      state.attempts.push(attempt);
      return () => { attempt.until ??= core.now(); };
    },
  };
}

/** Waits for the harness's login lock, as a provider that breaks D47 would; the read's signal still aborts it. */
export async function waitUnlocked(state: LoginState, instance: number, signal?: AbortSignal): Promise<void> {
  if (![...state.locks.values()].includes(instance)) return;
  const waiting = Symbol("read");
  state.readsWaiting.add(waiting);
  try {
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      state.lockWaiters.push({ instance, resolve });
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  } finally {
    state.readsWaiting.delete(waiting);
  }
}
