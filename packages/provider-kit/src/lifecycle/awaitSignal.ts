// ------------------------------------------------------------------------------------------------
//                awaitSignal.ts - Abortable observation of an owned asynchronous operation
// ------------------------------------------------------------------------------------------------

export function awaitSignal<T>(input: {
  readonly operation: Promise<T>;
  readonly signal: AbortSignal;
  readonly onLateResolution?: (value: T) => void;
}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = (): void => finish(() => reject(input.signal.reason instanceof Error
      ? input.signal.reason
      : new DOMException(
          typeof input.signal.reason === 'string' ? input.signal.reason : 'The operation was aborted.',
          'AbortError',
        )));
    input.signal.addEventListener('abort', onAbort, { once: true });
    input.operation.then(
      (value) => {
        if (settled) input.onLateResolution?.(value);
        else finish(() => resolve(value));
      },
      (error) => finish(() => reject(error)),
    );
    if (input.signal.aborted) onAbort();
  });
}
