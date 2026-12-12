// ------------------------------------------------------------------------------------------------
//                cleanupOwner.ts - The one owner every close, disposal, stop and cleanup retry is built on (item 7, review 43 A)
// ------------------------------------------------------------------------------------------------

import { openCodeCallerWait } from './joinedCalls.js';

/** What a cleanup attempt runs: it settles as it ends; `expired` says what its attempt's deadline means while it runs. */
export interface OpenCodeCleanupWork {
  readonly done: Promise<void>;
  /** At the attempt's deadline, the work still running: returns to settle the attempt, or throws its failure. */
  readonly expired?: () => void;
}

/**
 * How an attempt ended badly, for `classify`: its work's own failure, or its deadline reached first. `bound` aborts at
 * the attempt's deadline, after the attempt settled too (its timer is cleared then): what a bounded failure waits on.
 */
export type OpenCodeCleanupFailure = Readonly<{ error: unknown; timedOut: boolean; bound: AbortSignal }>;

export interface OpenCodeCleanupSpec<W extends OpenCodeCleanupWork> {
  /**
   * `attempt`: a call while an attempt is pending joins it, and once the work succeeded every call resolves (a close).
   * `work`: each call is an attempt of its own with its own deadline, joining the work still running, and with `retry`
   * running it once more if that joined work fails (a disposal, a stop, a cleanup retry).
   */
  readonly join: 'attempt' | 'work';
  readonly retry?: boolean;
  /** How many times work an attempt started runs while it fails (a server's stop): once by default. */
  readonly attempts?: number;
  /** The attempt's deadline, read as the attempt is armed; none for a stop no deadline of its own bounds. */
  readonly deadlineMs?: () => number | undefined;
  /** Refuses a call before anything else happens. */
  readonly validate?: () => void;
  /** Registers a public cleanup wait before listeners run. The returned function ends that wait. */
  readonly observe?: (signal: AbortSignal) => () => void;
  /** Runs after publishing the attempt. `joined` is true when an earlier attempt already started the work. */
  readonly announce?: (reason: unknown, joined: boolean) => void;
  /** The attempt's work, started once the listeners ran; work still running is joined instead. */
  readonly start: () => W;
  /** The failure the caller is told; the error itself when absent. */
  readonly classify?: (failure: OpenCodeCleanupFailure) => unknown;
  /** The deadline's failure when the work has no `expired` of its own. */
  readonly timeout?: () => unknown;
  /** Told once an attempt succeeded. */
  readonly succeeded?: () => void;
}

export interface OpenCodeCleanupOwner {
  readonly attempt: (reason?: unknown) => Promise<void>;
  /** The latest attempt published, unless it failed: in `attempt` mode, the one a call joins, settled or not. */
  readonly pending: () => Promise<void> | undefined;
  /** The work still running, past any deadline too: what a retry joins. */
  readonly work: () => Promise<void> | undefined;
  /** The latest attempt's deadline. */
  readonly deadline: () => AbortSignal | undefined;
  /** Once work succeeded (`attempt` mode): nothing is left to clean up. */
  readonly finished: () => boolean;
}

/**
 * The one implementation of a cleanup attempt. It alone validates a call, joins what runs, arms the deadline (cleared as
 * the attempt settles, so no timer outlives it), publishes the attempt and registers its work before any listener runs,
 * runs the listeners, starts the work, classifies how the attempt ended, and keeps the work a retry joins. `tests/cleanupCensus.test.ts` proves nothing else arms a cleanup deadline or runs a stop listener.
 */
export function createOpenCodeCleanupOwner<W extends OpenCodeCleanupWork>(spec: OpenCodeCleanupSpec<W>): OpenCodeCleanupOwner {
  let running: OpenCodeCleanupWork | undefined;
  let published: Promise<void> | undefined;
  let deadline: AbortSignal | undefined;
  let finished = false;

  /**
   * Registered at once, started by `launch`: a listener of the attempt joins this very work. A joined work has no
   * `launch`.
   */
  const begin = (): Readonly<{ work: OpenCodeCleanupWork; launch?: () => void }> => {
    if (running) return { work: running };
    let actual: W | undefined;
    let launch!: () => void;
    const done = new Promise<void>((resolve, reject) => {
      launch = () => {
        try {
          actual = spec.start();
          actual.done.then(resolve, reject);
        } catch (error) {
          reject(error);
        }
      };
    });
    const work: OpenCodeCleanupWork = { done, expired: () => {
      if (!actual?.expired) throw spec.timeout?.() ?? new DOMException('The OpenCode cleanup timed out.', 'TimeoutError');
      actual.expired();
    } };
    running = work;
    // First on `done`, so whoever settles next sees the work ended.
    void done.then(() => {
      if (running === work) running = undefined;
      if (spec.join === 'attempt') finished = true;
    }, () => { if (running === work) running = undefined; });
    return { work, launch };
  };

  function attempt(reason?: unknown): Promise<void> {
    // An attempt pending is joined before anything else, its caller's own refusal included (review 34 A).
    if (spec.join === 'attempt' && published) return published;
    spec.validate?.();
    if (finished) return Promise.resolve();
    const ms = spec.deadlineMs?.();
    const startedAt = Date.now();
    const expiry = new AbortController();
    const outcome = Promise.withResolvers<void>();
    let timedOut = false;
    let current: ReturnType<typeof begin> | undefined;
    deadline = expiry.signal;
    const leave = spec.observe?.(expiry.signal);
    const receipt = openCodeCallerWait(outcome.promise, expiry.signal, () => {
      timedOut = true;
      (running ?? current?.work)?.expired?.();
    }, () => leave?.());
    const timer = ms === undefined ? undefined : setTimeout(() => expiry.abort(new DOMException('The OpenCode cleanup timed out.', 'TimeoutError')), ms);
    const settled: Promise<void> = receipt.then(() => {
      if (spec.join === 'attempt') finished = true;
      spec.succeeded?.();
    }, (error: unknown) => {
      if (published === settled) published = undefined;
      if (!spec.classify) throw error;
      const bound = ms === undefined ? expiry.signal : AbortSignal.any([expiry.signal, AbortSignal.timeout(Math.max(0, startedAt + ms - Date.now()))]);
      throw spec.classify({ error, timedOut, bound });
    }).finally(() => {
      clearTimeout(timer);
    });
    published = settled;
    current = begin();
    let [tries, rejoined] = [0, false];
    const follow = (next: ReturnType<typeof begin>) => {
      current = next;
      if (next.launch) {
        tries += 1;
        next.launch();
      }
      next.work.done.then(outcome.resolve, (error: unknown) => {
        // Work this attempt started runs again while attempts are left; joined work that failed, once, with `retry`.
        const again = next.launch ? tries < (spec.attempts ?? 1) : spec.retry === true && !rejoined;
        if (!again) return outcome.reject(error);
        if (!next.launch) rejoined = true;
        follow(begin());
      });
    };
    spec.announce?.(reason, !current.launch);
    // Its work was registered before the listeners ran, so a call one of them makes, or its first step's, joins it.
    follow(current);
    return settled;
  }

  return Object.freeze({
    attempt,
    pending: () => published,
    work: () => running?.done,
    deadline: () => deadline,
    finished: () => finished,
  });
}
