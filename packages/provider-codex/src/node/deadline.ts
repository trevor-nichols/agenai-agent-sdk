// ------------------------------------------------------------------------------------------------
//                deadline.ts - Bounded waits on Codex that end on time whatever else holds Node running
// ------------------------------------------------------------------------------------------------

/**
 * Runs `operation` with a signal that aborts after `timeoutMs`. `AbortSignal.timeout` does not keep the
 * event loop alive, so a bound on an in-process or custom `spawn` Codex could never fire; this timer
 * does, and only until the operation settles.
 */
export async function withCodexDeadline<T>(timeoutMs: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), timeoutMs);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
