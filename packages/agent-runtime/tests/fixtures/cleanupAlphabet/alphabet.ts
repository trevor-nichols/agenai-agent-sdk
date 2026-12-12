// ------------------------------------------------------------------------------------------------
//                alphabet.ts - Item 7's cleanup alphabet for the runtime's owners, generated whole, and each call's exact outcome - Dependencies: none
// ------------------------------------------------------------------------------------------------

/** Item 7's bound on every public close and disposal, from the contract (the runtime README), never read from the runtime. */
export const DEADLINE_MS = 30_000;

/**
 * Every public cleanup action the runtime owns. Codex's own `close` and `dispose`, and the transport behaviours under
 * them, are the Codex package's half of the alphabet: its session model and its ledger enumerator generate them.
 */
export const ACTIONS = ["validated_close", "interaction_close", "retry_cleanup", "instance_dispose", "registry_dispose"] as const;
/** Each reason a close may carry, none included, and one the contract does not know. */
export const REASONS = [undefined, "idle", "shutdown", "replaced", "contract_rejected", "error", "other", "unsupported"] as const;
/** The caller's signal: live, already aborted as the call enters, or aborted by a listener of the stop the call runs. */
export const SIGNALS = ["live", "aborted", "aborted_in_listener"] as const;
/**
 * A listener of the stop: none; slow, advancing fake time synchronously by a whole deadline; reentrant, calling the same
 * action again with different input; or throwing.
 */
export const LISTENERS = ["none", "slow", "reentrant", "throwing"] as const;
/**
 * What the provider does: its cleanup completes, returns owed work, throws, or hangs; or its cleanup completes while an
 * operation the application holds output of goes on, and that operation then completes after the stop refused its
 * output, or throws after it. The operation's application observer is asynchronous and rejects.
 */
export const PROVIDERS = ["complete", "owed", "throw", "hang", "output_refused", "throw_after_refusal"] as const;

export type Action = (typeof ACTIONS)[number];
export type Reason = (typeof REASONS)[number];
export type SignalState = (typeof SIGNALS)[number];
export type Listener = (typeof LISTENERS)[number];
export type Provider = (typeof PROVIDERS)[number];

export interface Scenario {
  readonly action: Action;
  readonly reason: Reason | "n/a";
  readonly signal: SignalState | "n/a";
  readonly listener: Listener;
  readonly provider: Provider;
}

const DISPOSALS = new Set<Action>(["instance_dispose", "registry_dispose"]);
const CLEANUP_BEHAVIOURS = new Set<Provider>(["complete", "owed", "throw", "hang"]);

/** The whole alphabet: a disposal takes no reason or signal, and its provider has no operation to refuse output of. */
export function scenarios(): Scenario[] {
  return ACTIONS.flatMap((action) => DISPOSALS.has(action)
    ? LISTENERS.flatMap((listener) => PROVIDERS.filter((provider) => CLEANUP_BEHAVIOURS.has(provider))
      .map((provider): Scenario => ({ action, reason: "n/a", signal: "n/a", listener, provider })))
    : REASONS.flatMap((reason) => SIGNALS.flatMap((signal) => LISTENERS.flatMap((listener) => PROVIDERS
      .map((provider): Scenario => ({ action, reason, signal, listener, provider }))))));
}

/** What a call returns: completion, owed work, the deadline's outcome, the provider's failure, or the caller's own error. */
export type OutcomeKind = "complete" | "owed" | "deadline" | "provider_failure" | "caller_error" | "invalid_reason";

export interface Expected {
  readonly kind: OutcomeKind;
  /** Exactly when, in fake milliseconds from the call's entry. */
  readonly at: number;
  /** Provider cleanup calls this call makes, each carrying the first validated caller's reason. */
  readonly providerCalls: number;
  /** The operation the application holds output of: it ends as the session's stop. */
  readonly operation: "abort" | "none";
  /** For `retry_cleanup`: the retry's outcome and when, from its own entry; `none` where there is no retry to make. */
  readonly retry: Readonly<{ kind: OutcomeKind; at: number }> | "none";
  /** A reentered close has a live signal of its own and waits for the native outcome. */
  readonly reentered?: Readonly<{ kind: OutcomeKind; at: number }>;
  /** Errors the throwing listener raises, each once, uncaught as an EventTarget's are. */
  readonly uncaught: number;
}

/**
 * Item 7's outcome for one scenario. A call checks its input only when it would start an attempt: an unknown reason or a
 * signal aborted as it enters fails it with that error itself, before any stop or provider call. Otherwise its deadline
 * is armed before the stop's listeners run, so a slow listener's time counts: the call returns the attempt's outcome
 * when it settles by then (the slow listener consumed the whole deadline, so the work settles at its last instant), or at
 * exactly the deadline what is still owed. A reentered call joins, and the provider sees only the first input.
 */
export function expected(scenario: Scenario): Expected {
  const uncaught = scenario.listener === "throwing" ? 1 : 0;
  const settledAt = scenario.listener === "slow" ? DEADLINE_MS : 0;
  if (scenario.reason === "unsupported" || scenario.signal === "aborted") {
    return { kind: scenario.signal === "aborted" ? "caller_error" : "invalid_reason", at: 0, providerCalls: 0, operation: "none", retry: "none", uncaught: 0 };
  }
  const refused = scenario.provider === "output_refused" || scenario.provider === "throw_after_refusal";
  const kind: OutcomeKind = scenario.provider === "owed" ? "owed" : scenario.provider === "throw" ? "provider_failure"
    : scenario.provider === "hang" ? "deadline" : "complete";
  const at = kind === "deadline" ? DEADLINE_MS : settledAt;
  const providerCalls = scenario.action === "registry_dispose" ? 2 : 1;
  // A retry runs the attempt's own validated cleanup again: after a failure the provider completes; after the deadline
  // the attempt still holds, and the retry joins it until its own deadline.
  const departed = scenario.signal === "aborted_in_listener";
  const retry = departed || scenario.action !== "retry_cleanup" || (kind !== "provider_failure" && kind !== "deadline") ? "none" as const
    : kind === "provider_failure" ? { kind: "complete" as const, at: 0 } : { kind: "deadline" as const, at: DEADLINE_MS };
  const retryCalls = retry !== "none" && retry.kind === "complete" ? 1 : 0;
  return {
    kind: departed ? "caller_error" : kind,
    at: departed ? settledAt : at,
    providerCalls: providerCalls + retryCalls,
    operation: refused ? "abort" : "none",
    retry,
    ...(scenario.listener === "reentrant" ? { reentered: { kind, at } } : {}),
    uncaught,
  };
}
