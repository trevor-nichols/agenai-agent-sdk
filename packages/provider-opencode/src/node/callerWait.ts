// ------------------------------------------------------------------------------------------------
//                callerWait.ts - The waits on a shared write, an application caller's or a close's or disposal's observation, and its owner's port (item 7)
// ------------------------------------------------------------------------------------------------

/** An outcome reported at most once: close's, for a close caller who left (09:37), or a login's, for its departed reader (09:46). */
export interface OpenCodeOutcome {
  told: boolean;
}

/** One wait: how many values or results were handed to it, and how it ended. */
export interface OpenCodeCallerWait {
  readonly receipts: () => number;
  readonly ended: () => boolean;
  /** Ended because the runtime stopped the session to close it: what it was owed passes to close's callers. */
  readonly handed: () => boolean;
  /** Ended by its caller leaving first on its own: an abort, `return()`, `throw()` or deadline of its own. */
  readonly departed: () => boolean;
  /** A close's or disposal's observation, never an application caller: it carries only what no caller is owed. */
  readonly cleanup: boolean;
  /** The outcome a departed observation is owed, shared by the observations of one close or disposal. */
  readonly outcome: OpenCodeOutcome | undefined;
  /** Calls `listener` once, at the wait's next receipt or at its end. */
  readonly watch: (listener: () => void) => void;
}

export type OpenCodeWaitEnding = 'received' | 'departed' | 'handed';

/** The public operation a write serves. The transport registers its settlement at dispatch. */
export type OpenCodeWriteWait = 'waiting' | 'departed' | 'background';

/**
 * Ends a caller's wait with its result handed over; `depart` ends it as its caller leaves first, given the abort's
 * reason; `receive` hands it a value.
 */
export interface OpenCodeCallerLeave {
  (): void;
  readonly depart: (reason?: unknown) => void;
  readonly receive: () => void;
}

export interface OpenCodeWriteOwner {
  readonly waitState: () => OpenCodeWriteWait;
  /** The waits pending now: this owner's callers' and its participants'. */
  readonly waits: () => readonly OpenCodeCallerWait[];
  /** Calls `listener` once, as the next wait joins this owner or one of its participants; returns its removal. */
  readonly onJoin: (listener: () => void) => () => void;
  readonly observe: (settled: Promise<unknown>, report: () => void) => void;
  /** The outcome owed to a close's or disposal's observations that all left, while none of them waits. */
  readonly closeOutcome?: () => OpenCodeOutcome | undefined;
  /** Whether a close's or disposal's observation has joined this owner or a participant, waiting or not. */
  readonly observed?: () => boolean;
}

export class OpenCodeWait implements OpenCodeCallerWait {
  private count = 0;
  private ending: OpenCodeWaitEnding | undefined;
  private listeners: (() => void)[] = [];

  constructor(readonly cleanup: boolean, readonly outcome: OpenCodeOutcome | undefined = undefined) {}

  receipts(): number { return this.count; }
  ended(): boolean { return this.ending !== undefined; }
  handed(): boolean { return this.ending === 'handed'; }
  departed(): boolean { return this.ending === 'departed'; }
  watch(listener: () => void): void {
    if (this.ending) listener();
    else this.listeners.push(listener);
  }

  /** False once it had ended. A result handed over counts as a receipt. */
  end(ending: OpenCodeWaitEnding): boolean {
    if (this.ending) return false;
    this.ending = ending;
    if (ending === 'received') this.count += 1;
    return true;
  }

  receive(): void {
    if (this.ending) return;
    this.count += 1;
    this.notify();
  }

  notify(): void {
    const listeners = this.listeners;
    this.listeners = [];
    for (const listener of listeners) listener();
  }
}

/** Calls `ended` once every one of `present` has ended with nothing handed to any of them since, unless `closed` first. */
export function watchOpenCodeWaits(present: readonly OpenCodeCallerWait[], closed: () => boolean,
  ended: (waits: readonly OpenCodeCallerWait[]) => void): void {
  const seen = present.map((wait) => [wait, wait.receipts()] as const);
  let open = true;
  const check = () => {
    if (!open) return;
    if (closed() || seen.some(([wait, count]) => wait.receipts() > count)) open = false;
    else if (seen.every(([wait]) => wait.ended())) {
      open = false;
      ended(present);
    }
  };
  for (const wait of present) wait.watch(check);
}
