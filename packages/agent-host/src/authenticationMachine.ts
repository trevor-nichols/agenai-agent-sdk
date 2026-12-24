// ------------------------------------------------------------------------------------------------
//                authenticationMachine.ts - One instance's sign-in state, changed only by events - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import type { AgentAuthenticationFlow } from "@agen-ai/agent-protocol";
import {
  createAgentAuthenticationState,
  resolveAgentAuthenticationInteraction,
  type AgentAuthenticationProgress,
  type AgentAuthenticationState,
} from "@agen-ai/agent-runtime";

import { CLEANUP_FAILED, LOGIN_INCOMPLETE, failedPatch, type Failure } from "./authenticationFailures.js";
import { hideExpiredInteraction, watchAgentHostAuthentication, type AgentHostAuthenticationWatcher } from "./authenticationWatch.js";
import { publicFailure } from "./failures.js";
import type { Fence } from "./ledger.js";
import type { AgentHostAuthenticationState } from "./types.js";

/**
 * Every native outcome of the instance's sign-in, and each failure the host decides from one. Account reads, a login's
 * verification and a confirmed sign-out carry the generation they were taken in, and an account lands only while it is current.
 */
export type AuthenticationEvent =
  | Readonly<{ kind: "login_started"; attemptId: string; flow: AgentAuthenticationFlow; methodId?: string; implicit: boolean; expiresAt: string; stopDeadline: () => void }>
  | Readonly<{ kind: "login_progress"; attemptId: string; progress: AgentAuthenticationProgress }>
  | Readonly<{ kind: "login_verified"; attemptId: string; generation: number; account: AgentAuthenticationState | undefined }>
  | Readonly<{ kind: "login_ended"; attemptId: string }>
  | Readonly<{ kind: "login_decided"; attemptId: string; verdict: Verdict }>
  | Readonly<{ kind: "reader_ended"; attemptId: string; fence: Fence | null }>
  | Readonly<{ kind: "input_sent"; attemptId: string }>
  | Readonly<{ kind: "input_receipt"; attemptId: string; uncertain: boolean }>
  | Readonly<{ kind: "cancel_unsettled"; attemptId: string; refused: Failure | undefined }>
  | Readonly<{ kind: "sign_out_started" }>
  | Readonly<{ kind: "sign_out_unconfirmed" }>
  | Readonly<{ kind: "sign_out_failed"; error: unknown }>
  | Readonly<{ kind: "signed_out"; generation: number; account: AgentAuthenticationState | undefined }>
  | Readonly<{ kind: "account_read"; generation: number; account: AgentAuthenticationState }>;

/** What an ending decides when the harness reports no outcome of its own: the ending's phase, or a failure it found. */
export type Verdict = Readonly<{ phase: "canceled" | "expired" }> | Readonly<{ phase: "failed"; message: string; failure: Failure }>;

/**
 * The instance's one attempt the host knows. Its owned work is the reader until its iterator ends and every typed input
 * until its receipt arrives, or, after an uncertain receipt, until the attempt's ending; `relaying` holds until its first
 * terminal progress, its reader's end or the start of its ending; `terminal` is the harness's first terminal outcome, from
 * the reader or a receipt, which decides the attempt whether or not it was relayed. The login deadline runs exactly while
 * the attempt is relayed or owns typed input.
 */
interface Attempt {
  readonly id: string;
  readonly flow: AgentAuthenticationFlow;
  readonly methodId: string | undefined;
  readonly implicit: boolean;
  readonly deadlineAt: string;
  relaying: boolean;
  reader: "live" | "ended";
  /** The host started the attempt's ending: only its definitive receipt, or the harness's own outcome, decides it. */
  ending: boolean;
  terminal?: AgentAuthenticationProgress["status"];
  /** The output offset of the latest terminal prompt, from the reader or a receipt: an older prompt changes nothing. */
  offset?: number;
  /** The error a `failed` terminal progress carried. */
  terminalError?: unknown;
  /** The failure a reader that threw left: published, but only the attempt's ending or later proof decides the attempt. */
  lost?: unknown;
  /** The attempt's result is published: once, from the harness's outcome or a definitive ending. */
  decided: boolean;
  inputs: number;
  /** Typed input whose receipt was uncertain: the harness may still act on it, so only the attempt's ending decides. */
  uncertainInput: boolean;
  /** The attempt's latest published state: what a command that targets it returns. */
  published: AgentHostAuthenticationState;
  readonly stopDeadline: () => void;
}

export type AttemptView = Readonly<Pick<Attempt, "id" | "flow" | "methodId" | "implicit" | "relaying" | "reader" | "terminal" | "inputs" | "uncertainInput" | "published">>;

const ENDED = { canceled: "Sign-in canceled.", expired: "Sign-in expired." } as const;

export function createAuthenticationMachine(input: Readonly<{ instanceId: string; providerKey: string; flows: readonly AgentAuthenticationFlow[] }>) {
  const watchers = new Set<AgentHostAuthenticationWatcher>();
  const unknownAccount = () => createAgentAuthenticationState({ status: "unknown", checkedAt: new Date().toISOString() });
  /** Moves on at every transition the harness confirmed: a completed sign-in, a confirmed sign-out. */
  let generation = 0;
  /** The last account read, and the generation it was read in: in any later generation the host reports `unknown`. */
  let stored = { account: unknownAccount(), generation };
  let unknown = { account: stored.account, generation };
  let attempt: Attempt | null = null;
  let state: AgentHostAuthenticationState = Object.freeze({
    instanceId: input.instanceId, providerKey: input.providerKey, account: stored.account,
    flows: input.flows, phase: "idle", flowId: null, interaction: null, expiresAt: null, message: null,
  });

  const accountNow = () => {
    if (stored.generation === generation) return stored.account;
    if (unknown.generation !== generation) unknown = { account: unknownAccount(), generation };
    return unknown.account;
  };
  /** The one publication path: a patch that sets a phase drops the previous error; the account is always the current one. */
  const publish = (patch: Partial<AgentHostAuthenticationState>): AgentHostAuthenticationState => {
    const { error: _previous, ...withoutError } = state;
    state = Object.freeze({ ...(patch.phase !== undefined ? withoutError : state), ...patch, account: accountNow() });
    if (attempt !== null && state.flowId === attempt.id) attempt.published = state;
    for (const watcher of watchers) watcher.push(state);
    return state;
  };
  /** Keeps an account read in `taken` only while that generation is current; reports whether it landed. */
  const land = (account: AgentAuthenticationState | undefined, taken: number) => {
    if (account === undefined || taken !== generation) return false;
    stored = { account, generation };
    return true;
  };
  const current = () => state.account === accountNow() ? state : Object.freeze({ ...state, account: accountNow() });
  const known = (attemptId: string) => attempt?.id === attemptId ? attempt : null;
  /** An attempt whose reader threw before its ending began: its harness may still be signing in, and only its ending or later proof decides it. */
  const unresolved = (owner: Attempt) => owner.lost !== undefined && !owner.ending && undecided(owner);
  /** An attempt the host stops relaying keeps its deadline while it owns typed input or is unresolved. */
  const settle = (owner: Attempt) => {
    if (!owner.relaying && owner.inputs === 0 && !owner.uncertainInput && !unresolved(owner)) owner.stopDeadline();
  };
  const stopRelaying = (owner: Attempt) => {
    owner.relaying = false;
    settle(owner);
  };
  /**
   * The harness's first terminal outcome, from the reader or a receipt's progress, decides the attempt at once, relayed or
   * not; a completed sign-in is a confirmed transition, published once its account read lands. A terminal prompt older than
   * the latest one, by its output offset, from either source, changes nothing.
   */
  const progress = (owner: Attempt, event: AgentAuthenticationProgress) => {
    if (owner.terminal !== undefined) return state;
    if (event.status === "awaiting_user") {
      const interaction = resolveAgentAuthenticationInteraction(owner.flow, event) ?? null;
      if (interaction?.kind === "terminal") {
        if (owner.offset !== undefined && interaction.outputOffset < owner.offset) return state;
        owner.offset = interaction.outputOffset;
      }
      const expiresAt = event.expiresAt && Date.parse(event.expiresAt) < Date.parse(owner.deadlineAt)
        ? event.expiresAt : owner.deadlineAt;
      return !owner.relaying ? state : publish({ phase: "waiting", interaction, expiresAt, message: "Complete sign-in to continue." });
    }
    owner.terminal = event.status;
    owner.terminalError = event.error;
    stopRelaying(owner);
    if (event.status === "completed") {
      generation += 1;
      return publish({ phase: "verifying", interaction: null, expiresAt: null, message: "Checking the harness sign-in." });
    }
    return decide(owner, { phase: "failed", message: "Sign-in failed.", failure: { error: event.error ?? LOGIN_INCOMPLETE } });
  };
  /** Publishes the attempt's result once: the harness's own terminal outcome when it reported one, otherwise the ending's verdict. */
  const decide = (owner: Attempt, verdict: Verdict) => {
    if (owner.decided || owner.terminal === "completed") return state;
    owner.decided = true;
    if (owner.terminal === "failed") return publish(failedPatch("Sign-in failed.", { error: owner.terminalError ?? LOGIN_INCOMPLETE }));
    if (owner.terminal === undefined && verdict.phase === "failed") return publish(failedPatch(verdict.message, verdict.failure));
    const phase = (owner.terminal ?? verdict.phase) as "canceled" | "expired";
    return publish({ phase, interaction: null, expiresAt: null, message: ENDED[phase] });
  };
  /**
   * A reader that ended cleanly with no outcome decides the attempt failed, unless an ending or typed input in flight can
   * still decide it. A reader that threw leaves the harness's sign-in unknown: its error is published at once, and the
   * attempt stays undecided while its fence stands, until its ending or later progress, such as a receipt's, decides it.
   */
  const undecided = (owner: Attempt) => !owner.decided && owner.terminal === undefined;
  const incomplete = (owner: Attempt) => {
    if (undecided(owner) && owner.lost === undefined && owner.reader === "ended" && !owner.ending && owner.inputs === 0 && !owner.uncertainInput) {
      return decide(owner, { phase: "failed", message: "Sign-in failed.", failure: { error: LOGIN_INCOMPLETE } });
    }
    return state;
  };
  const readerEnded = (owner: Attempt, fence: Fence | null) => {
    owner.reader = "ended";
    if (fence !== null) owner.lost = fence.cleanup.errors[0];
    stopRelaying(owner);
    if (fence === null) return incomplete(owner);
    return publish({ message: CLEANUP_FAILED, error: publicFailure(owner.lost, CLEANUP_FAILED) });
  };
  const replace = (next: Attempt | null) => {
    attempt?.stopDeadline();
    attempt = next;
  };

  const apply = (event: AuthenticationEvent): AgentHostAuthenticationState => {
    if (event.kind === "account_read") return land(event.account, event.generation) ? publish({}) : current();
    if (event.kind === "signed_out") {
      if (event.generation !== generation) return current();
      land(event.account, event.generation);
      return publish({ phase: "idle", flowId: null, interaction: null, expiresAt: null, message: "Signed out." });
    }
    if (event.kind === "sign_out_started") {
      replace(null);
      return state;
    }
    if (event.kind === "sign_out_unconfirmed") {
      return publish({ phase: "idle", flowId: null, interaction: null, expiresAt: null, message: "The harness is still signing out." });
    }
    if (event.kind === "sign_out_failed") return publish({ ...failedPatch("The harness could not sign out.", { error: event.error }), flowId: null });
    if (event.kind === "login_started") {
      replace({ id: event.attemptId, flow: event.flow, methodId: event.methodId, implicit: event.implicit,
        deadlineAt: event.expiresAt, relaying: true, reader: "live", ending: false, decided: false, inputs: 0, uncertainInput: false,
        published: state, stopDeadline: event.stopDeadline });
      return publish({ phase: "starting", flowId: event.attemptId, interaction: null, expiresAt: event.expiresAt, message: "Starting sign-in." });
    }
    const owner = known(event.attemptId);
    if (owner === null) return state;
    switch (event.kind) {
      case "login_progress": return progress(owner, event.progress);
      case "login_verified":
        land(event.account, event.generation);
        return publish({ phase: "succeeded", expiresAt: null, message: "Sign-in complete." });
      case "login_ended":
        owner.ending = true;
        stopRelaying(owner);
        return state.interaction === null ? state : publish({ interaction: null, expiresAt: null, message: "Ending sign-in." });
      case "login_decided": {
        owner.uncertainInput = false;
        const decided = decide(owner, event.verdict);
        settle(owner);
        return decided;
      }
      case "reader_ended": return readerEnded(owner, event.fence);
      case "input_sent":
        owner.inputs += 1;
        return state;
      case "input_receipt":
        owner.inputs -= 1;
        owner.uncertainInput ||= event.uncertain;
        settle(owner);
        return incomplete(owner);
      case "cancel_unsettled":
        if (!undecided(owner)) return state;
        return publish({ interaction: null, ...(event.refused === undefined
          ? { message: "The harness has not confirmed the sign-in ended." }
          : { message: "The harness could not cancel the sign-in.", error: publicFailure(event.refused.error, "The harness could not cancel the sign-in.") }) });
    }
  };

  return Object.freeze({
    apply: (event: AuthenticationEvent) => hideExpiredInteraction(apply(event)),
    /** The current state; its account is `unknown` until a read begun in the current generation lands. */
    state: () => hideExpiredInteraction(current()),
    /** The generation an account read is taken in; a confirmed transition moves it on. */
    generation: () => generation,
    /** Moves the generation on as the harness confirms a sign-out, before its account is read, so no older read lands. */
    confirmSignOut: () => (generation += 1),
    attempt: (attemptId?: string): AttemptView | null => attemptId === undefined ? attempt : known(attemptId),
    /** The attempt's reader threw and nothing has decided it yet. */
    unresolved: (attemptId: string) => { const owner = known(attemptId); return owner !== null && unresolved(owner); },
    /** The state a command that targeted `view`'s attempt returns: its latest publication, with the current account. */
    result: (view: AttemptView): AgentHostAuthenticationState => hideExpiredInteraction(
      view.published.account === accountNow() ? view.published : Object.freeze({ ...view.published, account: accountNow() })),
    /** The attempt the host still relays, if any. */
    relaying: (): AttemptView | null => attempt?.relaying === true ? attempt : null,
    inputsInFlight: (): readonly string[] => attempt !== null && attempt.inputs > 0 ? [attempt.id] : [],
    watch: (signal?: AbortSignal) => watchAgentHostAuthentication(signal, current, watchers),
    /** Ends the machine with its controller: the attempt's deadline stops and every watcher closes. */
    close: () => {
      attempt?.stopDeadline();
      for (const watcher of watchers) watcher.close();
    },
  });
}

export type AuthenticationMachine = ReturnType<typeof createAuthenticationMachine>;
