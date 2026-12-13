// ------------------------------------------------------------------------------------------------
// environmentSelectionWaiter.ts - Bounded skill revalidation admission - Native read lifecycle
// ------------------------------------------------------------------------------------------------

import { awaitSignal } from './awaitSignal.js';
import { createAbortScope } from './abortScope.js';

/** One selected turn may wait for native inventory I/O; reads themselves still reject overlap. */
export function createProviderEnvironmentSelectionWaiter(input: {
  readonly active: () => Promise<unknown> | null;
  readonly ownerSignal: AbortSignal;
  readonly deadlineMs: number;
}) {
  let waiting = false;

  return async function runWhenIdle<Value>(operation: () => Promise<Value>, caller: AbortSignal): Promise<Value> {
    caller.throwIfAborted();
    input.ownerSignal.throwIfAborted();
    if (waiting) throw new Error('provider_environment_selection_capacity');
    if (input.active() === null) return operation();

    waiting = true;
    const scope = createAbortScope({ ownerSignal: input.ownerSignal, callerSignal: caller });
    const timeout = setTimeout(() => scope.abort(new Error('provider_environment_selection_wait_deadline')), input.deadlineMs);
    try {
      for (let active = input.active(); active !== null; active = input.active()) {
        await awaitSignal({ operation: active.then(() => undefined, () => undefined), signal: scope.signal });
      }
      scope.signal.throwIfAborted();
      return operation();
    } finally {
      clearTimeout(timeout);
      scope.dispose();
      waiting = false;
    }
  };
}
