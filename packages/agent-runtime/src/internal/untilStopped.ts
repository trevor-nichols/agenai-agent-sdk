// ------------------------------------------------------------------------------------------------
//                untilStopped.ts - An application callback as a session's close joins it - Dependencies: none
// ------------------------------------------------------------------------------------------------

/** What `untilStopped` resolves to when the session stopped before the work settled. */
export const SESSION_STOPPED: unique symbol = Symbol("session stopped");

/**
 * `work`'s outcome, or `SESSION_STOPPED` once `signal` (the session's stop) aborts first. From its close on, the
 * application's own callbacks hold no session work, so a paused one never keeps the close waiting; what they report
 * later is still delivered to whoever observes `work` itself.
 */
export function untilStopped<Value>(work: Promise<Value>, signal: AbortSignal): Promise<Value | typeof SESSION_STOPPED> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      void work.catch(() => {});
      return resolve(SESSION_STOPPED);
    }
    const stop = (): void => resolve(SESSION_STOPPED);
    signal.addEventListener("abort", stop, { once: true });
    work.then((value) => { signal.removeEventListener("abort", stop); resolve(value); },
      (cause: unknown) => { signal.removeEventListener("abort", stop); reject(cause); });
  });
}
