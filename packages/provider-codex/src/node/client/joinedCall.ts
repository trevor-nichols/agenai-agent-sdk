import { isAgentRuntimeSessionCloseReason } from '@agen-ai/agent-runtime';

// The native call settles independently of the public callers still awaiting its receipt.
export type CodexCallWaitState = 'unobserved' | 'waiting' | 'departed';

/** A bounded observation of shared work. Leaving releases this observer synchronously. */
export function waitForCodexCaller<Value>(
  operation: Promise<Value>,
  signal: AbortSignal | undefined,
  onAbort: () => NoInfer<Value> = () => { throw signal?.reason; },
  departed?: () => void,
): Promise<Value> {
  if (!signal) return departed ? operation.finally(departed) : operation;
  return new Promise<Value>((resolve, reject) => {
    let active = true;
    const leave = () => {
      if (!active) return;
      active = false;
      signal.removeEventListener('abort', abort);
      departed?.();
    };
    const abort = () => {
      leave();
      try { resolve(onAbort()); } catch (error) { reject(error); }
    };
    void operation.then((value) => { leave(); resolve(value); }, (error: unknown) => { leave(); reject(error); });
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

/** One order for every group's joins and departures, so a departure is judged at the moment it happened. */
let moment = 0;
/** When each caller's signal was first seen aborted: the moment that caller left, whichever wait saw it first. */
const departures = new WeakMap<AbortSignal, number>();
const departedAt = (signal: AbortSignal): number => {
  let at = departures.get(signal);
  if (at === undefined) departures.set(signal, at = ++moment);
  return at;
};

/**
 * `cleanup`: the callers of a close, whose own writes are never orphaned; every owning cleanup's callers decide them at
 * settlement. Otherwise the callers of a public write.
 */
export function createCodexCallWaiters<Operation extends string>(operation: Operation, kind: 'public' | 'cleanup' = 'public') {
  let count = 0;
  let joined = false;
  /** Closes and disposals observing this call as their own cleanup, each with its own callers when it has them. */
  const cleanups = new Set<{ readonly owners?: { readonly state: () => CodexCallWaitState } }>();
  /** When each cleanup joined and left, so a caller that left before it joined is judged at its own departure. */
  const spans: { readonly from: number; to: number }[] = [];
  /**
   * The last caller left while a close or disposal had joined this call as its own, or because the runtime's close
   * ended its wait: the call is that cleanup's from then, and its callers decide the receipt.
   */
  let taken = false;
  /** The moment the last caller left, which decided `taken`. */
  let decidedAt = 0;
  const join = (signal?: AbortSignal) => {
    joined = true;
    if (signal?.aborted) {
      // A caller that left before it joined (a join deferred until the write existed) is judged at its departure,
      // unless a caller still here or one that left later decides.
      const at = departedAt(signal);
      if (count === 0 && at > decidedAt) {
        decidedAt = at;
        taken = spans.some(({ from, to }) => from < at && at < to) || isAgentRuntimeSessionCloseReason(signal.reason);
      }
      return () => undefined;
    }
    count++;
    let active = true;
    const leave = () => {
      if (!active) return;
      active = false;
      count--;
      const at = signal?.aborted ? departedAt(signal) : ++moment;
      if (count === 0) {
        decidedAt = at;
        taken = cleanups.size > 0 || signal?.aborted === true && isAgentRuntimeSessionCloseReason(signal.reason);
      }
      signal?.removeEventListener('abort', leave);
    };
    signal?.addEventListener('abort', leave, { once: true });
    return leave;
  };
  /**
   * A close or disposal joins the call as its own cleanup, until the returned function is called. Given its own callers,
   * it waits only while one of them does: once all have returned, a deadline included, a settlement is reported.
   */
  const joinCleanup = (owners?: { readonly state: () => CodexCallWaitState }) => {
    const cleanup = owners === undefined ? {} : { owners };
    cleanups.add(cleanup);
    const span = { from: ++moment, to: Infinity };
    spans.push(span);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      cleanups.delete(cleanup);
      span.to = ++moment;
    };
  };
  const cleanupWaits = () => [...cleanups].some(({ owners }) => owners === undefined || owners.state() === 'waiting');
  return {
    operation,
    join,
    joinCleanup,
    /** Whether a close or disposal has joined the call as its own cleanup now. */
    cleanupJoined: () => cleanups.size > 0,
    state: (): CodexCallWaitState => count > 0 || cleanupWaits() ? 'waiting' : joined ? 'departed' : 'unobserved',
    /**
     * Every application caller left on its own (its abort, return or deadline, or with its receipt), the last of them
     * before any close or disposal joined the call. A settlement after that is owed its one report, whatever follows.
     */
    departedOnItsOwn: () => kind === 'public' && joined && count === 0 && !taken,
    /** Internal cleanup can observe settlement without registering an application caller. */
    observe: <Value>(operation: Promise<Value>, signal: AbortSignal | undefined, accepted: NoInfer<Value>) => waitForCodexCaller(operation, signal, () => accepted),
    /** A close's own observation of the call, joined as its cleanup for as long as it waits. */
    observeAsCleanup: <Value>(operation: Promise<Value>, signal: AbortSignal | undefined, accepted: NoInfer<Value>) =>
      waitForCodexCaller(operation, signal, () => accepted, joinCleanup()),
    wait<Value>(operation: Promise<Value>, signal: AbortSignal | undefined, accepted: NoInfer<Value>): Promise<Value> {
      return waitForCodexCaller(operation, signal, () => accepted, join(signal));
    },
  };
}

export type CodexCallWaiters<Operation extends string = string> = ReturnType<typeof createCodexCallWaiters<Operation>>;
