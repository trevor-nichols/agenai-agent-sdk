// ------------------------------------------------------------------------------------------------
//                fakeClock.ts - Fake time for a whole composition, moving only while nothing else can run - Dependencies: node:test mock timers
// ------------------------------------------------------------------------------------------------

import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

/** What holds the clock still: an immediate queued, or an I/O request or job the event loop still owes. */
const BUSY = /^(?:Immediate|FSReqCallback|FSReqPromise|GetAddrInfoReqWrap|GetNameInfoReqWrap|QueryReqWrap|WriteWrap|ShutdownWrap|ConnectWrap)$|Job$/u;

/**
 * Fake `setTimeout`, `setInterval` (`node:timers/promises` included), `Date` and `performance.now` for the rest of the
 * test, on one clock that advances a millisecond at a time and only while the event loop is idle. Work between timers
 * takes none of it, so a deadline fires at its exact time and a return is measured exactly, with no allowance.
 */
export function fakeClock(t: TestContext): void {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  // The mock replaces the builtins' own exports; a module's named import of them sees that only once synced.
  syncBuiltinESMExports();
  t.mock.method(performance, 'now', () => Date.now());
  let running = true;
  const step = () => {
    if (!running) return;
    if (!process.getActiveResourcesInfo().some((kind) => BUSY.test(kind))) t.mock.timers.tick(1);
    setImmediate(step);
  };
  setImmediate(step);
  t.after(() => {
    running = false;
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
}
