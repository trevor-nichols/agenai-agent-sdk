// ------------------------------------------------------------------------------------------------
//                outputHolds.ts - Output waits while the credential set is learned or refreshed, bounded (item 6) - Dependencies: none
// ------------------------------------------------------------------------------------------------

/** Whose reads a wait is for: one OpenCode process (`nativeServer.ts`), so its held output ends only its own waits. */
export type OpenCodeHoldScope = object;

/** The waits every output path makes for reads that teach the credential set (`credentials.ts` exposes them). */
export interface OpenCodeOutputHolds {
  readonly refreshing: (refresh: Promise<unknown>, scope?: OpenCodeHoldScope) => void;
  readonly refreshed: () => Promise<void> | undefined;
  /** The waits in flight now, and none begun later: what work that must follow them, and holds output itself, awaits. */
  readonly inFlight: () => Promise<void>;
  /** `settled` once the wait ends: its reads answered, its bound lapsed (reported late), or the holds were disposed. */
  readonly holding: (scope?: OpenCodeHoldScope) => Readonly<{ sending: (withinMs?: number) => void; done: (finished?: boolean) => void; settled: Promise<void> }>;
  /**
   * Called when a wait did not finish (its read failed, was refused with a `false` result or `done(false)`, or had not
   * answered by its bound), with the wait's scope: once per scope until output is released, since every wait holds the
   * same output. Returns what stops the calls.
   */
  readonly whenRefreshLate: (listener: (scope?: OpenCodeHoldScope) => void) => () => void;
  /** `scope`'s held output reached its bound: each of its waits whose read was sent ends now, reported late. */
  readonly expire: (scope: OpenCodeHoldScope) => void;
  readonly dispose: () => void;
}

export function createOpenCodeOutputHolds(waitMs: number): OpenCodeOutputHolds {
  const refreshes = new Set<Promise<void>>();
  const late = new Set<(scope?: OpenCodeHoldScope) => void>();
  const timers = new Set<NodeJS.Timeout>();
  /** The waits whose read was sent (their bound started), by scope: what held output reaching its bound may end. */
  const sent = new Map<OpenCodeHoldScope, Set<() => void>>();
  /** The scopes already reported late since output was last released. */
  const reported = new Set<OpenCodeHoldScope | undefined>();
  const disposed = Promise.withResolvers<void>();
  let ended = false;
  /**
   * Output waits until `refresh` settles, the holds are disposed, or the wait lapses: `waitMs` after the returned bound
   * starts (the read is sent), or when its scope's held output reaches its bound (`expire`), reported late either way.
   */
  const holdOutput = (refresh: Promise<unknown>, scope?: OpenCodeHoldScope) => {
    const expired = Promise.withResolvers<void>();
    let timer: NodeJS.Timeout | undefined;
    const forget = () => sent.get(scope!)?.delete(lapse);
    let counted = false;
    const unfinished = () => {
      if (counted || ended) return;
      counted = true;
      if (reported.has(scope)) return;
      reported.add(scope);
      for (const listener of [...late]) listener(scope);
    };
    const lapse = () => {
      forget();
      unfinished();
      expired.resolve();
    };
    const answered = refresh.then((result) => { if (result === false) unfinished(); }, unfinished);
    const done = Promise.race([answered, expired.promise, disposed.promise]).finally(() => {
      forget();
      if (!timer) return;
      clearTimeout(timer);
      timers.delete(timer);
    });
    refreshes.add(done);
    void done.then(() => {
      refreshes.delete(done);
      if (refreshes.size === 0) reported.clear();
    });
    const bound = (withinMs = waitMs) => {
      if (timer || ended) return;
      timer = setTimeout(lapse, withinMs);
      timer.unref();
      timers.add(timer);
      if (scope) sent.set(scope, (sent.get(scope) ?? new Set()).add(lapse));
    };
    return { bound, done };
  };
  return Object.freeze({
    refreshing: (refresh: Promise<unknown>, scope?: OpenCodeHoldScope) => { holdOutput(refresh, scope).bound(); },
    refreshed: () => refreshes.size === 0 ? undefined : (async () => {
      while (refreshes.size > 0) await Promise.all(refreshes);
    })(),
    inFlight: () => Promise.all([...refreshes]).then(() => undefined),
    holding: (scope?: OpenCodeHoldScope) => {
      const learned = Promise.withResolvers<boolean>();
      const held = holdOutput(learned.promise, scope);
      return Object.freeze({ sending: (withinMs?: number) => held.bound(withinMs), done: (finished = true) => learned.resolve(finished), settled: held.done });
    },
    whenRefreshLate: (listener: (scope?: OpenCodeHoldScope) => void) => {
      late.add(listener);
      return () => { late.delete(listener); };
    },
    expire: (scope: OpenCodeHoldScope) => { for (const lapse of [...sent.get(scope) ?? []]) lapse(); },
    dispose: () => {
      ended = true;
      disposed.resolve();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
    },
  });
}
