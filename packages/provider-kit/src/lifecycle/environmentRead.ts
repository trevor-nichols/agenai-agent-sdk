// ------------------------------------------------------------------------------------------------
//                environmentRead.ts - Shared native environment read owner
// ------------------------------------------------------------------------------------------------

import { createAbortScope } from './abortScope.js';
import { createProviderEnvironmentSelectionWaiter } from './environmentSelectionWaiter.js';

const MAXIMUM_DEADLINE_MS = 30_000;

export interface ProviderEnvironmentReadOwner {
  readonly run: <Value>(
    operation: (signal: AbortSignal) => Promise<Value>,
    caller: AbortSignal,
  ) => Promise<Value>;
  /** Admit one selected turn after retained inventory I/O has settled. */
  readonly runWhenIdle: ProviderEnvironmentReadOwner['run'];
  /** Join the retained native operation after retirement or caller abort. */
  readonly drain: () => Promise<void>;
  /** Abort future admission and the active operation's composed signal. */
  readonly dispose: () => void;
}

/**
 * Own one provider environment control operation at a time.
 *
 * Provider control getters are not uniformly cancellable.  The caller's
 * composed signal is therefore aborted immediately, while `active` remains
 * retained until the operation itself settles.  This prevents a canceled
 * getter from overlapping a replacement read or from being released while a
 * provider SDK still owns the underlying session resource.
 */
export function createProviderEnvironmentReadOwner(input: {
  readonly onDeadline: (error: Error) => void;
  readonly deadlineMs?: number;
}): ProviderEnvironmentReadOwner {
  const deadlineMs = input.deadlineMs ?? MAXIMUM_DEADLINE_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAXIMUM_DEADLINE_MS) {
    throw new Error('provider_environment_deadline_invalid');
  }

  const lifetime = new AbortController();
  let retired = false;
  let retirementError: Error | null = null;
  let active: Promise<unknown> | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  const waitForSelection = createProviderEnvironmentSelectionWaiter({
    active: () => active, ownerSignal: lifetime.signal, deadlineMs,
  });

  function run<Value>(
    operation: (signal: AbortSignal) => Promise<Value>,
    caller: AbortSignal,
  ): Promise<Value> {
    caller.throwIfAborted();
    if (retired) throw retirementError ?? new Error('provider_environment_control_retired');
    if (active) throw new Error('provider_environment_read_in_progress');

    const scope = createAbortScope({
      ownerSignal: lifetime.signal,
      callerSignal: caller,
    });
    const timer = setTimeout(() => {
      activeTimer = null;
      retired = true;
      const error = new Error('provider_environment_control_deadline');
      retirementError = error;
      lifetime.abort(error);
      input.onDeadline(error);
    }, deadlineMs);
    activeTimer = timer;

    const pending = Promise.resolve().then(() => {
      scope.signal.throwIfAborted();
      return operation(scope.signal);
    });
    active = pending;

    const settle = (): void => {
      clearTimeout(timer);
      if (activeTimer === timer) activeTimer = null;
      if (active === pending) active = null;
      scope.dispose();
    };
    void pending.then(settle, settle);
    return pending;
  }

  return Object.freeze({
    run,
    runWhenIdle: <Value>(operation: (signal: AbortSignal) => Promise<Value>, caller: AbortSignal) =>
      waitForSelection(() => run(operation, caller), caller),
    async drain(): Promise<void> {
      const pending = active;
      if (pending) await pending.then(() => undefined, () => undefined);
    },
    dispose(): void {
      if (retired) return;
      retired = true;
      retirementError = new Error('provider_environment_control_retired');
      if (activeTimer) clearTimeout(activeTimer);
      activeTimer = null;
      lifetime.abort(retirementError);
    },
  });
}
