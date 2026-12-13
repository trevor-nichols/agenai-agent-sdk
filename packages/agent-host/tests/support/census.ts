// ------------------------------------------------------------------------------------------------
//                census.ts - Host invariants checked over one seeded interleaving
// ------------------------------------------------------------------------------------------------

import { AgentHostCleanupError, AgentHostError, type AgentHostAuthenticationState } from "../../src/index.js";
import { checkSettledCall, checkStep } from "./censusLiveness.js";
import { CANARY, type Latch, type LatchKind, type PausedProvider } from "./pausedProvider.js";

export const OPERATIONS = ["open", "run", "stream", "interrupt", "steer", "park", "timeout", "resume", "close", "dispose",
  "catalog", "account", "materialize", "login", "respond", "cancel", "sign_out", "sign_out_dispose", "retry", "resume_b", "run_b", "close_b",
  "readiness", "startup"] as const;
export type Operation = Exclude<(typeof OPERATIONS)[number], "resume_b" | "run_b" | "close_b" | "sign_out_dispose" | "readiness" | "startup">;

export interface Call {
  readonly operation: Operation;
  readonly subject: string;
  /** The host the call went to: 0 is the first host, 1 the second host sharing its store and provider. */
  readonly host: number;
  /** The provider clock when the call was issued, to order it against native events. */
  readonly at: number;
  /** A disposal, or the retry of a disposal's cleanup error, which disposes again. */
  readonly disposal?: boolean;
  settled?: { ok: boolean; value?: unknown; error?: unknown };
  settledAt?: number;
  checked?: boolean;
  /** Read synchronously when the call settled, before any later step could change it. */
  recordLeft?: boolean;
  signingOutLeft?: boolean;
  /** The application aborted this read; the host, not the call, owns the provider's read from then on. */
  aborted?: boolean;
  /** A resume that returned the handle this host already held for the id. */
  reused?: boolean;
  /** Runs as the provider's native read is entered: the application aborts its read in that moment. */
  enter?: () => void;
  /** The open or resume that handed out the handle this call used: a record still naming its owner was never taken over. */
  acquirer?: Call;
  /** A refused interrupt hands the native work it started (the request's fallback cancel and what that starts) to this turn. */
  handedTo?: Call;
  /** A cleanup retry the application awaits inside a turn's own `onEvent` callback. */
  inCallback?: boolean;
  /** Settles with the call, never rejecting. */
  finished?: Promise<void>;
}

/**
 * The latest host to acquire each session id, and whether that host's handle has closed it since. Only host 0 opens
 * records; a record the second host raced to acquire may outlive both hosts' handles, and resuming it acquires it again.
 */
export type Acquisitions = Map<string, { host: number; state: "handed" | "closed" }>;

const SESSION_LATCHES: readonly LatchKind[] = ["open", "open_cleanup", "resume", "close", "turn", "resolve", "interrupt", "steer",
  "record_save", "record_delete"];
/** A login attempt's own outputs, cleanup and sign-in check belong to the flow, not to the call that started it. */
const FLOW_LATCHES: readonly LatchKind[] = ["login", "login_cleanup"];

export function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function hasCanary(value: unknown, canary: string = CANARY, seen = new Set<unknown>()): boolean {
  if (typeof value === "string") return value.includes(canary);
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (value instanceof Error && (hasCanary(value.message, canary, seen) || hasCanary(value.cause, canary, seen))) return true;
  if (value instanceof AggregateError && value.errors.some((error) => hasCanary(error, canary, seen))) return true;
  return Object.values(value).some((entry) => hasCanary(entry, canary, seen));
}

const isUnsettled = (error: unknown): boolean => error instanceof AgentHostError ? error.code === "agent_host_request_unsettled"
  : error instanceof AgentHostCleanupError && isUnsettled(error.errors[0]);
const callOf = (latch: Latch) => latch.owner as Call | undefined;
/** The call that owns a latch now: its starter, or the turn a refused interrupt handed its work to. */
const ownerOf = (latch: Latch) => { const owner = callOf(latch); return owner?.handedTo ?? owner; };
/** A record write outside disposal touches only the application's store; disposal's own record writes stay its work. */
const storeOnly = (latch: Latch) => latch.kind.startsWith("record_") && callOf(latch)?.disposal !== true;
const standaloneRead = (latch: Latch) => (latch.kind === "catalog" || latch.kind === "account")
  && ["catalog", "account"].includes(callOf(latch)?.operation ?? "");
const anyRead = (latch: Latch) => latch.kind === "catalog" || latch.kind === "account";

export interface CensusContext {
  readonly provider: PausedProvider;
  readonly calls: readonly Call[];
  readonly states: readonly AgentHostAuthenticationState[];
  readonly acquisitions: Acquisitions;
  readonly record: (rule: string, call?: Call) => void;
}

/** Per-call rules run once, when the call settles; global rules run after every step. */
export function checkInvariants({ provider, calls, states, acquisitions, record }: CensusContext) {
  const pendingFor = (host: number, kinds: readonly LatchKind[], subject?: string) => provider.pending.some((latch) =>
    latch.instance === host && kinds.includes(latch.kind) && (subject === undefined || latch.subject === subject));
  const hostOwned = (host: number) => provider.pending.filter((latch) => latch.instance === host && !storeOnly(latch) && latch.kind !== "dispose");
  for (const call of calls) {
    if (call.settled === undefined || call.checked) continue;
    call.checked = true;
    const { ok, value, error } = call.settled;
    const retained = !ok && error instanceof AgentHostCleanupError;
    if (call.operation === "interrupt" && !ok) call.handedTo = calls.find((other) => (other.operation === "run" || other.operation === "stream")
      && other.host === call.host && other.subject === call.subject && other.settled === undefined);
    const ownsLatch = provider.pending.some((latch) => ownerOf(latch) === call && !FLOW_LATCHES.includes(latch.kind)
      && !(latch.kind === "account" && call.operation === "login"));
    if (ownsLatch && !call.aborted && !retained) record("resolved-before-native-settled", call);
    if (call.operation === "dispose" && ok && hostOwned(call.host).length > 0) record("resolved-before-native-settled", call);
    if (call.operation === "close" && ok && pendingFor(call.host, SESSION_LATCHES, call.subject)) record("resolved-before-native-settled", call);
    if (call.operation === "cancel" && ok && provider.pending.some((latch) => latch.subject === call.subject
      && (latch.kind === "login_cleanup" || (latch.kind === "cancel" && latch.owner === call)))) record("resolved-before-native-settled", call);
    if (call.operation === "cancel" && ok && provider.loginsLive.has(call.subject)) record("resolved-before-native-settled", call);
    if (call.operation === "login" && ok) {
      const flowId = (value as AgentHostAuthenticationState).flowId;
      if (provider.pending.some((latch) => latch.subject !== flowId && FLOW_LATCHES.concat("cancel").includes(latch.kind))) {
        record("resolved-before-native-settled", call);
      }
      if ([...provider.loginsLive.keys()].some((attemptId) => attemptId !== flowId)) record("login-overlaps-live-attempt", call);
    }
    if (call.operation === "close" && ok && provider.liveFor(call.host, call.subject) > 0) record("native-session-survives-shutdown", call);
    if (call.operation === "dispose" && ok && provider.liveOn(call.host) > 0) record("native-session-survives-shutdown", call);
    if (call.operation === "close" && ok && call.recordLeft) record("record-left-after-close", call);
    if (call.operation === "dispose" && ok && call.host === 0) {
      for (const sessionId of provider.stored) {
        const raced = calls.some((other) => other.host === 1 && other.subject === sessionId);
        if (!raced && acquisitions.get(sessionId)?.state !== "handed") record("record-left-without-session", call);
      }
    }
    if (call.operation === "run" && !retained && [...provider.requests.values()].some((request) => request.owner === call)) {
      record("request-pending-after-run", call);
    }
    if (call.operation === "run" && provider.refusedCancels.has(call) && !ok && !isUnsettled(error)) record("unsettled-masked", call);
    if (call.operation === "sign_out" && ok && call.signingOutLeft) record("sign-out-resolved-while-live", call);
    checkSettledCall(call, { provider, calls, states, acquisitions, record });
    if (call.operation === "resume" && ok && call.reused && (provider.owners.some((work) => ["session", "steer"].includes(work.kind) && work.instance === call.host
      && work.subject === call.subject && work.until === undefined) || provider.pending.some((latch) => latch.instance === call.host
      && latch.subject === call.subject && ["interrupt", "close"].includes(latch.kind) && ["run", "stream"].includes(callOf(latch)?.operation ?? "")))) {
      record("session-reused-during-teardown", call);
    }
    if (call.operation === "interrupt" && ok && provider.acceptedInterrupts.has(call) && (provider.turnsLive.get(`${call.host}:${call.subject}`) ?? 0) > 0) {
      record("interrupt-resolved-while-turn-live", call);
    }
    const acquisition = call.operation === "resume" ? call : call.acquirer;
    if (!ok && error instanceof AgentHostError && error.code === "agent_host_session_superseded" && acquisition !== undefined
      && provider.tokenCalls.get(provider.tokens.get(call.subject) ?? "") === acquisition) {
      record("superseded-without-ownership-loss", call);
      if (provider.lostAcks.has(provider.tokens.get(call.subject) ?? "")) record("uncertain-write-unreconciled", call);
    }
    if (!ok && hasCanary(error)) record("provider-text-in-public-error", call);
    if (ok && hasCanary(value)) record("provider-text-in-public-result", call);
    if (!ok && error instanceof AgentHostError && error.code === "agent_host_authentication_failed" && error.failure === undefined) {
      record("failure-metadata-missing", call);
    }
  }
  for (const host of [0, 1]) {
    if (provider.liveOn(host) > 1) record("capacity-exceeded-by-live-sessions");
    const harnessBusy = (on: number) => [...provider.loginsLive.values(), ...provider.inputsLive.values()].includes(on) || provider.signOutsLive.has(on)
      || [...provider.openingsLive].some((key) => key.startsWith(`${on}:`));
    if (provider.released(host) && (provider.liveOn(host) > 0 || hostOwned(host).length > 0 || harnessBusy(host))) {
      record("instance-released-before-owners-settled");
    }
    const disposals = calls.filter((call) => call.operation === "dispose" && call.host === host && call.settled === undefined);
    if (disposals.length > 0 && provider.pending.some((latch) => latch.instance === host && anyRead(latch))) record("read-not-aborted-by-disposal");
    for (const failure of provider.ownedOpenings) {
      if (failure.instance === host && disposals.some((call) => failure.at > call.at)) record("disposal-not-prompt-after-uncertain-opening");
    }
    const liveWork = provider.owners.filter((work) => work.instance === host && work.until === undefined);
    if (provider.released(host) && liveWork.some((work) => work.uncertain)) record("uncertain-outcome-without-fence");
    if (provider.pending.length === 0) {
      const suspendedLocks = [...provider.locks].some(([attemptId, on]) => on === host && provider.suspended.has(attemptId));
      if (provider.readsWaiting.size > 0 && suspendedLocks) record("verification-blocks-login-reader");
      for (const call of calls.filter((candidate) => candidate.host === host && candidate.settled === undefined
        && (candidate.operation === "dispose" || candidate.operation === "cancel"))) {
        const blocked = provider.inputWaiters.filter((waiter) => waiter.instance === host && (call.operation === "dispose" || waiter.attemptId === call.subject));
        if (blocked.some((waiter) => !provider.attempts.some((attempt) => attempt.kind === "login" && attempt.subject === waiter.attemptId && attempt.at >= call.at))) {
          record("teardown-queued-behind-work", call);
        }
      }
      for (const call of calls.filter((candidate) => candidate.disposal && candidate.host === host && candidate.settled === undefined)) {
        const joined = calls.filter((other) => other.host === host && (other.settledAt ?? Infinity) >= call.at);
        const recovered = (work: (typeof liveWork)[number]) => provider.attempts.some((attempt) => attempt.kind === work.kind
          && attempt.instance === work.instance && attempt.subject === work.subject && joined.includes(attempt.owner as Call));
        if (liveWork.some((work) => !recovered(work))) record("recovery-blocked-behind-recovered-work", call);
      }
    }
    const disposedAt = calls.find((call) => call.operation === "dispose" && call.host === host)?.at;
    if (disposedAt !== undefined && provider.opens.some((open) => open.instance === host && open.at > disposedAt)) {
      record("native-opened-after-disposal-began");
    }
  }
  if (provider.callsAfterRelease.length > 0) record("native-call-after-release");
  if (provider.opensDuringLogin.length > 0) record("session-opened-during-login");
  if (provider.loginsDuringOpen.length > 0) record("login-started-during-opening");
  if (provider.pending.some((latch) => standaloneRead(latch) && callOf(latch)?.aborted)) record("read-ignores-abort");
  if (provider.abortedRecoveries.length > 0) record("recovery-aborted");
  checkStep({ provider, calls, states, acquisitions, record });
  checkFlows(states, provider, record);
}

function checkFlows(states: readonly AgentHostAuthenticationState[], provider: PausedProvider, record: (rule: string) => void) {
  const order: string[] = [];
  for (const state of states) {
    if (hasCanary(state)) record("provider-text-in-public-state");
    const failedAttempt = /^paused_(?:login|login_cleanup|respond|cancel)_failed:(.+)$/u.exec(state.error?.code ?? "")?.[1];
    if (failedAttempt !== undefined && failedAttempt !== state.flowId) record("state-crosses-flows");
    if (state.flowId === null) continue;
    if (!order.includes(state.flowId)) order.push(state.flowId);
    else if (order.at(-1) !== state.flowId) record("state-crosses-flows");
    const code = state.interaction?.kind === "device_code" ? state.interaction.userCode
      : state.interaction?.kind === "terminal" ? /code (\S+) to/u.exec(state.interaction.output)?.[1] : undefined;
    if (code !== undefined && provider.userCodes.get(state.flowId) !== code) record("state-crosses-flows");
  }
}

/**
 * A run or stream reopens a parked session natively only while its host holds the record, and a record is deleted only
 * while neither the deleting host's own native session nor the current holder's is live.
 */
export function observeOwnership(acquisitions: Acquisitions, record: (rule: string, call?: Call) => void, calls: readonly Call[],
  pending: () => readonly Latch[]) {
  return {
    /**
     * A login never starts beside a native session the host has not installed: one whose opening failed, or whose
     * opening is still rolling back with its native close in flight.
     */
    loginStarted(instance: number, liveSessions: readonly string[]) {
      for (const sessionId of liveSessions) {
        const latest = calls.filter((call) => call.host === instance && call.subject === sessionId
          && (call.operation === "open" || call.operation === "resume")).at(-1);
        const closing = pending().some((latch) => latch.kind === "close" && latch.instance === instance && latch.subject === sessionId);
        if (latest !== undefined && latest.settled === undefined && closing) record("login-beside-uninstalled-session");
        const holder = acquisitions.get(sessionId);
        if (holder?.host === instance && holder.state === "handed") continue;
        const opening = calls.filter((call) => call.host === instance && call.subject === sessionId
          && (call.operation === "open" || call.operation === "resume") && (call.settled?.ok === true || call.settled?.error instanceof AgentHostCleanupError)).at(-1);
        if (opening?.settled?.ok === false) record("login-beside-failed-opening");
      }
    },
    resumed(sessionId: string, instance: number, owner: unknown) {
      const call = owner as Call | undefined;
      if ((call?.operation === "run" || call?.operation === "stream") && acquisitions.get(sessionId)?.host !== instance) {
        record("stale-handle-resumed", call);
      }
    },
    deleted(sessionId: string, owner: unknown, liveOn: (instance: number) => number) {
      const deleter = (owner as Call | undefined)?.host ?? 0;
      const holder = acquisitions.get(sessionId)?.host ?? deleter;
      if (liveOn(deleter) > 0 || (holder !== deleter && liveOn(holder) > 0)) record("record-deleted-while-live");
    },
  };
}

/**
 * Resolve latches entered before a request deadline passed must have been aborted by it. A resolution that ignores its
 * abort until its session closes must see the turn's native teardown begin once the host's own cancel outlived a
 * deadline that passed after it was dispatched, or an answer outlived two: the deadline never waits behind the dispatch it ends.
 */
export function checkDeadline(provider: PausedProvider, before: readonly Latch[], tickAt: number, record: (rule: string) => void) {
  if (before.some((latch) => latch.kind === "resolve" && provider.pending.includes(latch))) record("dispatch-outlived-deadline");
  for (const bound of provider.closeBound.filter((candidate) => candidate.waiting && candidate.since < tickAt)) {
    bound.ticks += 1;
    const ended = provider.endings.some((ending) => ending.instance === bound.instance && ending.sessionId === bound.sessionId && ending.at >= bound.since);
    if (bound.ticks >= (bound.disposition === "canceled" ? 1 : 2) && !ended) record("deadline-waits-behind-dispatch");
  }
}

/**
 * A disposal that rejects while harness work it inherited is still live must have attempted that work's native recovery
 * itself, or joined a call that did: a failed opening's cleanup, a retained login's cancel, a sign-out's confirmation.
 */
export function checkRecovery({ provider, calls, record }: CensusContext) {
  /** A steering effect lives in its session until the session's native close ends it. */
  const recoveredBy = (kind: string) => kind === "steer" ? "session" : kind;
  for (const call of calls.filter((candidate) => candidate.disposal)) {
    if (call.settled?.ok !== false) continue;
    const end = call.settledAt!;
    const joined = calls.filter((other) => other.host === call.host && other.at <= end && (other.settledAt ?? Infinity) >= call.at);
    for (const work of provider.owners) {
      if (work.instance !== call.host || work.from >= call.at || (work.until !== undefined && work.until <= end)) continue;
      const attempted = provider.attempts.some((attempt) => attempt.kind === recoveredBy(work.kind) && attempt.instance === work.instance
        && attempt.subject === work.subject && (joined.includes(attempt.owner as Call) || (attempt.at < call.at && (attempt.until ?? Infinity) > call.at)));
      if (!attempted) record(`recovery-skipped-by-disposal-${work.kind}`, call);
    }
  }
}

/** After the final retries and disposals: every call settled, and a successful disposal left nothing native behind. */
export function checkSettlement({ provider, calls, record }: CensusContext, disposed: readonly boolean[]) {
  for (const call of calls) if (call.settled === undefined) record("call-never-settled", call);
  if (disposed.some((done) => !done)) return record("cleanup-not-retryable");
  if (provider.liveOn(0) + provider.liveOn(1) > 0) record("native-session-survives-shutdown");
  if (provider.loginsLive.size > 0) record("login-survives-shutdown");
  if (provider.inputsLive.size > 0) record("login-input-survives-shutdown");
  if (provider.signOutsLive.size > 0) record("sign-out-survives-shutdown");
  if (provider.openingsLive.size > 0) record("failed-opening-survives-shutdown");
  if (provider.requests.size > 0) record("request-pending-after-dispose");
  if (!provider.released(0) || !provider.released(1) || !provider.released(2)) record("instance-kept-after-disposal");
}
