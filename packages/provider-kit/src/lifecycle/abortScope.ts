// ------------------------------------------------------------------------------------------------
//                abortScope.ts - Native cancellation and deadline composition - Dependencies: none
// ------------------------------------------------------------------------------------------------

const MAXIMUM_TIMER_DELAY_MS = 2_147_483_647;

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface CreateAbortScopeInput {
  readonly ownerSignal?: AbortSignal;
  readonly callerSignal?: AbortSignal;
  readonly deadline?: Date;
  readonly now?: () => number;
}

export interface AbortScope {
  readonly signal: AbortSignal;
  readonly abort: (reason?: unknown) => void;
  readonly dispose: () => void;
}

export class AbortScopeError extends Error {
  constructor(readonly kind: 'invalid_deadline') {
    super('Abort scope deadline is invalid.');
    this.name = 'AbortScopeError';
  }
}

// ------------------------------------------------------------------------------------------------
//                Scope
// ------------------------------------------------------------------------------------------------

export function createAbortScope(
  input: CreateAbortScopeInput = {},
): AbortScope {
  const deadlineEpochMs = input.deadline?.getTime();
  if (deadlineEpochMs !== undefined && !Number.isFinite(deadlineEpochMs)) {
    throw new AbortScopeError('invalid_deadline');
  }

  const controller = new AbortController();
  const sourceSignals = new Set(
    [input.ownerSignal, input.callerSignal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    ),
  );
  const listeners = new Map<AbortSignal, () => void>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const removeSources = (): void => {
    for (const [signal, listener] of listeners) {
      signal.removeEventListener('abort', listener);
    }
    listeners.clear();
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const abort = (reason?: unknown): void => {
    if (controller.signal.aborted) return;
    controller.abort(reason);
    removeSources();
  };

  for (const signal of sourceSignals) {
    if (signal.aborted) {
      abort(signal.reason);
      break;
    }
    const listener = (): void => abort(signal.reason);
    listeners.set(signal, listener);
    signal.addEventListener('abort', listener, { once: true });
  }

  const scheduleDeadline = (): void => {
    if (
      deadlineEpochMs === undefined
      || controller.signal.aborted
      || disposed
    ) {
      return;
    }
    const remainingMs = deadlineEpochMs - (input.now?.() ?? Date.now());
    if (remainingMs <= 0) {
      abort(new DOMException('The operation timed out.', 'TimeoutError'));
      return;
    }
    timer = setTimeout(
      scheduleDeadline,
      Math.min(remainingMs, MAXIMUM_TIMER_DELAY_MS),
    );
  };
  scheduleDeadline();

  return Object.freeze({
    signal: controller.signal,
    abort,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      removeSources();
    },
  });
}
