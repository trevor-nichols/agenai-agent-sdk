// ------------------------------------------------------------------------------------------------
//                pausedPairs.ts - Native operations that settle only once the host dispatched another on the resource
// ------------------------------------------------------------------------------------------------

/** One resource's native operations: a session's, a login attempt's, or an instance's. */
export type PairResource = "session" | "attempt" | "instance";

/** `first` settles only once the host has dispatched `second` on the same resource after it, or the contract's own release came. */
export interface Pair {
  readonly resource: PairResource;
  readonly first: string;
  readonly second: string;
}

const SESSION_FIRST = ["turn", "resolve", "interrupt", "steer"] as const;
const SESSION_SECOND = ["turn", "resolve", "interrupt", "steer", "close"] as const;
const ATTEMPT_FIRST = ["login", "input", "cancel"] as const;
const ATTEMPT_SECOND = ["login", "input", "cancel", "abort"] as const;

/**
 * Every ordered pair of distinct operations the host can dispatch on one resource, except those no host could satisfy: a
 * close precedes everything else the host sends its session; the host ends a flow before it cancels it, so no input
 * follows a cancel; and no read starts once disposal began. A `turn` or `login` second is the host pulling that iterator
 * again. Same-kind pairs are not generated: two concurrent calls of one kind, such as two public `steer()` calls, both
 * reach the provider and are held only by the contract's own releases. A read held for native `dispose` is released by
 * its signal's abort, as the contract requires of every instance read, so the pair checks that native `dispose` never
 * comes while a read is live.
 */
export const PAIRS: readonly Pair[] = [
  ...SESSION_FIRST.flatMap((first) => SESSION_SECOND.filter((second) => second !== first)
    .map((second): Pair => ({ resource: "session", first, second }))),
  ...ATTEMPT_FIRST.flatMap((first) => ATTEMPT_SECOND.filter((second) => second !== first && !(first === "cancel" && second === "input"))
    .map((second): Pair => ({ resource: "attempt", first, second }))),
  { resource: "instance", first: "read", second: "dispose" },
];

export const describePair = (pair: Pair | null) => pair === null ? "none" : `${pair.resource}:${pair.first}<-${pair.second}`;

/**
 * Holds a pair's first operation until the second is dispatched on its resource. The contract's own releases still
 * apply: a successful close settles a session's work, an abort ends a login iterator once its cleanup ran, a definitive
 * cancel settles an attempt's input and an attempt whose login has ended settles its cancel.
 */
export function createPairGates(pair: Pair | null) {
  const counts = new Map<string, number>();
  const waiters = new Set<{ readonly op: string; readonly key: string; readonly since: number; readonly resolve: () => void }>();
  const count = (op: string, key: string) => counts.get(`${op}@${key}`) ?? 0;
  /** Gates still waiting, for a census rule to name the operation a stalled call waits on. */
  const waiting = new Set<string>();
  return {
    pair,
    waiting,
    /** How many times the host dispatched `op` on `key`, the reader abort of a login attempt included. */
    dispatches: count,
    dispatched(op: string, key: string) {
      counts.set(`${op}@${key}`, count(op, key) + 1);
      for (const waiter of [...waiters]) {
        if (waiter.op !== op || waiter.key !== key || count(op, key) <= waiter.since) continue;
        waiters.delete(waiter);
        waiter.resolve();
      }
    },
    async gate(op: string, key: string, release?: Promise<unknown>): Promise<void> {
      if (pair === null || pair.first !== op) return;
      const label = `${op}@${key}`;
      waiting.add(label);
      let waiter!: { readonly op: string; readonly key: string; readonly since: number; readonly resolve: () => void };
      const dispatched = new Promise<void>((resolve) => { waiter = { op: pair.second, key, since: count(pair.second, key), resolve }; });
      waiters.add(waiter);
      try {
        await Promise.race([dispatched, ...(release === undefined ? [] : [release.then(() => undefined, () => undefined)])]);
      } finally {
        waiters.delete(waiter);
        waiting.delete(label);
      }
    },
  };
}

export type PairGates = ReturnType<typeof createPairGates>;

/** Settles when `signal` aborts; never rejects. */
export const whenAborted = (signal: AbortSignal | undefined) => new Promise<void>((resolve) => {
  if (signal === undefined) return;
  if (signal.aborted) return resolve();
  signal.addEventListener("abort", () => resolve(), { once: true });
});
