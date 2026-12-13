/** Admission and resource callbacks keep their original result and failure semantics. */
export function callCodexApplication<T>(invoke: () => T): T {
  return invoke();
}

/** Observe unexpected promise returns as well as synchronous failures. */
export function invokeCodexCallback<T>(invoke: () => T, report: (failure: unknown) => void): T | Promise<Awaited<T> | undefined> | undefined {
  try {
    const result = callCodexApplication(invoke);
    if ((typeof result === 'object' && result !== null) || typeof result === 'function') {
      if ('then' in result) return Promise.resolve(result).catch((failure: unknown) => { report(failure); return undefined; });
    }
    return result;
  } catch (failure) {
    report(failure);
  }
}

export function discardCodexCallbackResult(result: unknown): void {
  notifyCodexObserver(() => result);
}

export function notifyCodexObserver(invoke: () => unknown): void {
  void invokeCodexCallback(invoke, () => undefined);
}

/** An unexpected asynchronous return supplies no value to a synchronous hook. */
export function readCodexCallback<T>(invoke: () => unknown, accepts: (value: unknown) => value is T, report = () => {}): T | undefined {
  const value = invokeCodexCallback(invoke, report);
  return accepts(value) ? value : undefined;
}
