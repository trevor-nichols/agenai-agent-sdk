// ------------------------------------------------------------------------------------------------
//                exitGrace.ts - An OpenCode that exits closes its connections before its exit is seen - Dependencies: constants
// ------------------------------------------------------------------------------------------------

import { OPENCODE_FAILURE_EXIT_WAIT_MS } from './constants.js';

/** How long after its event stream fails a spawned OpenCode that still answers may be seen exiting, its exit then the cause. */
export const OPENCODE_EXIT_GRACE_MS = 250;

/**
 * Whether `failure` (a server's) settles once a read got no answer at all from it, which an exiting OpenCode gives: the
 * read is then that failure. It is awaited within `withinMs`, what is left of the read's own bound (an opening's learning
 * budget, a request's deadline), and never longer than a failure report waits for an exit; with none left, the read is a
 * failed read. A server `stopped` meanwhile (a teardown) ends the wait at once: what that cut short is no failure of its
 * own either.
 */
export function openCodeFailsWithin(failure: Promise<unknown>, stopped: AbortSignal, withinMs: number): Promise<boolean> {
  if (stopped.aborted) return Promise.resolve(true);
  if (withinMs <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const settle = (failed: boolean) => {
      clearTimeout(timer);
      stopped.removeEventListener('abort', ended);
      resolve(failed);
    };
    const ended = () => settle(true);
    const timer = setTimeout(() => settle(false), Math.min(withinMs, OPENCODE_FAILURE_EXIT_WAIT_MS));
    stopped.addEventListener('abort', ended, { once: true });
    void failure.then(ended, ended);
  });
}
