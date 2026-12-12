// ------------------------------------------------------------------------------------------------
//                model.ts - Item 7's rules for one cleanup port, as the reference the enumerator checks every wrapper against - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * Item 7's bound on every public close and disposal, from the contract (the runtime README's 30-second cleanup attempt),
 * never read from the runtime under test.
 */
export const CLEANUP_DEADLINE_MS = 30_000;

/** Item 7's limit on an owed outcome: at most 64 entries, each at most 256 characters; past it, the provider's contract failure. */
export const OWED_ENTRY_LIMIT = 64;

/**
 * What one provider `close` or `dispose` call does: completes, returns owed work, returns more owed entries than the
 * contract allows, throws, waits until released and then completes or rejects, or never settles.
 */
export const BEHAVIOURS = ["complete", "owed", "overflow", "throw", "hang", "hang_reject", "never"] as const;
export type Behaviour = (typeof BEHAVIOURS)[number];

/** How the application's host binding release answers: at once, only once released, or failing the first time. */
export const RELEASES = ["ok", "held", "fails_once"] as const;
export type ReleaseMode = (typeof RELEASES)[number];

/**
 * A close an abort listener of the stop makes while the first runs: none, or one whose input differs from the first's by
 * nothing but its missing signal, by its reason, by a signal of its own, or by a signal its caller cancels at once. Each
 * joins the first attempt and waits independently. The provider sees only the first caller's reason.
 */
export const REENTRIES = ["none", "same", "reason", "signal", "canceled"] as const;
export type Reentry = (typeof REENTRIES)[number];

/** An operation the close finds: none, one whose output the application holds, or one whose output arrives after the stop. */
export const DETACHMENTS = ["none", "held", "late"] as const;
export type Detachment = (typeof DETACHMENTS)[number];

/** What one public call must do, and whether it calls the provider. */
export type Expectation = Readonly<{
  kind: "complete" | "owed" | "failed_by_provider" | "contract_failure" | "failed_by_release" | "deadline";
  providerCall: boolean;
}>;

/**
 * One cleanup port under item 7. A public call while an attempt runs joins it and returns at its deadline; one after an
 * owed or failed attempt calls the provider again, never reusing that result; none calls it after completion. A
 * session's work after the provider's cleanup (its host binding release) is retried without calling the provider.
 */
export class CleanupPortModel {
  private providerCalls = 0;
  private providerDone = false;
  private completed = false;
  private running = false;
  private releaseFailed = false;
  private stuck = false;
  /** What holds the running attempt: a provider call, or the host binding release once the provider completed. */
  private held: "hang" | "hang_reject" | "never" | "release" | null = null;
  /** Once the holds are released, a held call settles at once: `hang` completes, `hang_reject` fails, a held release passes. */
  private released = false;

  constructor(private readonly behaviours: readonly Behaviour[], private readonly release: ReleaseMode = "ok") {}

  get done(): boolean { return this.completed; }
  /** A provider call that never settles holds its attempt for good: every later call joins it and returns at its deadline. */
  get neverSettles(): boolean { return this.stuck; }

  /**
   * Every hold is released and the running attempt goes on to its end: a held provider call completes (the session's
   * host binding release then runs as configured) or rejects, a held host binding release completes, and a provider
   * call that never settles keeps holding.
   */
  releaseHolds(): void {
    this.released = true;
    if (!this.running || this.held === "never") return;
    this.running = false;
    if (this.held === "hang") {
      this.providerDone = true;
      if (this.release === "fails_once" && !this.releaseFailed) this.releaseFailed = true;
      else this.completed = true;
    }
    if (this.held === "release") this.completed = true;
    this.held = null;
  }

  call(): Expectation {
    if (this.completed) return { kind: "complete", providerCall: false };
    if (this.running) return { kind: "deadline", providerCall: false };
    let providerCall = false;
    if (!this.providerDone) {
      providerCall = true;
      const behaviour = this.behaviours[this.providerCalls] ?? "complete";
      this.providerCalls += 1;
      if (behaviour === "owed") return { kind: "owed", providerCall };
      if (behaviour === "throw" || (behaviour === "hang_reject" && this.released)) return { kind: "failed_by_provider", providerCall };
      if (behaviour === "overflow") return { kind: "contract_failure", providerCall };
      if ((behaviour === "hang" && !this.released) || behaviour === "hang_reject" || behaviour === "never") {
        this.running = true;
        this.held = behaviour;
        this.stuck = behaviour === "never";
        return { kind: "deadline", providerCall };
      }
      this.providerDone = true;
    }
    if (this.release === "held" && !this.released) {
      this.running = true;
      this.held = "release";
      return { kind: "deadline", providerCall };
    }
    if (this.release === "fails_once" && !this.releaseFailed) {
      this.releaseFailed = true;
      return { kind: "failed_by_release", providerCall };
    }
    this.completed = true;
    return { kind: "complete", providerCall };
  }
}

/** Every sequence of `length` behaviours, the provider completing on the call after them. */
export function behaviourSequences(length: number): Behaviour[][] {
  if (length === 0) return [[]];
  return behaviourSequences(length - 1).flatMap((rest) => BEHAVIOURS.map((behaviour) => [behaviour, ...rest]));
}
