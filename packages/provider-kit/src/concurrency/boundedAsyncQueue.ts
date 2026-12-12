// ------------------------------------------------------------------------------------------------
//                boundedAsyncQueue.ts - Bounded asynchronous FIFO delivery - Dependencies: none
// ------------------------------------------------------------------------------------------------

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type BoundedAsyncQueueErrorKind =
  | 'invalid_limit'
  | 'invalid_item'
  | 'overflow'
  | 'closed'
  | 'aborted'
  | 'failed';

export class BoundedAsyncQueueError extends Error {
  constructor(
    readonly kind: BoundedAsyncQueueErrorKind,
    options?: ErrorOptions,
  ) {
    super(`Bounded asynchronous queue ${kind.replaceAll('_', ' ')}.`, options);
    this.name = 'BoundedAsyncQueueError';
  }
}

export interface BoundedAsyncQueueOptions<TValue> {
  readonly maximumItems: number;
  readonly maximumBytes?: number;
  readonly measureBytes?: (value: TValue) => number;
}

export interface BoundedAsyncQueue<TValue> {
  readonly push: (value: TValue) => void;
  readonly next: (signal?: AbortSignal) => Promise<TValue>;
  readonly poll: () => TValue | null;
  readonly fail: (cause: unknown) => void;
  readonly close: () => void;
}

interface BufferedValue<TValue> {
  readonly value: TValue;
  readonly bytes: number;
}

interface QueueWaiter<TValue> {
  readonly resolve: (value: TValue) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

// ------------------------------------------------------------------------------------------------
//                Validation
// ------------------------------------------------------------------------------------------------

function positiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function assertOptions<TValue>(
  options: BoundedAsyncQueueOptions<TValue>,
): void {
  if (
    !positiveSafeInteger(options.maximumItems)
    || (options.maximumBytes !== undefined
      && !positiveSafeInteger(options.maximumBytes))
    || (options.maximumBytes === undefined) !== (options.measureBytes === undefined)
  ) {
    throw new BoundedAsyncQueueError('invalid_limit');
  }
}

function measuredBytes<TValue>(
  options: BoundedAsyncQueueOptions<TValue>,
  value: TValue,
): number {
  if (!options.measureBytes) return 0;
  try {
    const bytes = options.measureBytes(value);
    if (!positiveSafeInteger(bytes)) {
      throw new BoundedAsyncQueueError('invalid_item');
    }
    return bytes;
  } catch (error) {
    if (error instanceof BoundedAsyncQueueError) throw error;
    throw new BoundedAsyncQueueError('invalid_item', { cause: error });
  }
}

// ------------------------------------------------------------------------------------------------
//                Queue
// ------------------------------------------------------------------------------------------------

export function createBoundedAsyncQueue<TValue>(
  options: BoundedAsyncQueueOptions<TValue>,
): BoundedAsyncQueue<TValue> {
  assertOptions(options);

  const buffered: BufferedValue<TValue>[] = [];
  const waiters: QueueWaiter<TValue>[] = [];
  let bufferedBytes = 0;
  let failure: BoundedAsyncQueueError | null = null;
  let closed = false;

  const rejectWaiters = (error: Error): void => {
    for (const waiter of waiters.splice(0)) {
      waiter.cleanup();
      waiter.reject(error);
    }
  };

  const shift = (): BufferedValue<TValue> | undefined => {
    const entry = buffered.shift();
    if (!entry) return undefined;
    bufferedBytes -= entry.bytes;
    return entry;
  };

  return Object.freeze({
    push(value: TValue): void {
      if (closed || failure) return;
      if (value === null || value === undefined) {
        throw new BoundedAsyncQueueError('invalid_item');
      }
      const bytes = measuredBytes(options, value);
      const waiter = waiters.shift();
      if (waiter) {
        waiter.cleanup();
        waiter.resolve(value);
        return;
      }
      if (
        buffered.length >= options.maximumItems
        || (
          options.maximumBytes !== undefined
          && bufferedBytes + bytes > options.maximumBytes
        )
      ) {
        failure = new BoundedAsyncQueueError('overflow');
        rejectWaiters(failure);
        throw failure;
      }
      buffered.push({ value, bytes });
      bufferedBytes += bytes;
    },
    next(signal?: AbortSignal): Promise<TValue> {
      if (failure) return Promise.reject(failure);
      const entry = shift();
      if (entry) return Promise.resolve(entry.value);
      if (closed) {
        return Promise.reject(new BoundedAsyncQueueError('closed'));
      }
      if (signal?.aborted) {
        return Promise.reject(
          new BoundedAsyncQueueError('aborted', { cause: signal.reason }),
        );
      }

      return new Promise<TValue>((resolve, reject) => {
        const onAbort = (): void => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          reject(new BoundedAsyncQueueError('aborted', { cause: signal?.reason }));
        };
        const waiter: QueueWaiter<TValue> = {
          resolve,
          reject,
          cleanup: () => signal?.removeEventListener('abort', onAbort),
        };
        waiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    poll(): TValue | null {
      if (failure) throw failure;
      return shift()?.value ?? null;
    },
    fail(cause: unknown): void {
      if (closed || failure) return;
      failure = new BoundedAsyncQueueError('failed', { cause });
      rejectWaiters(failure);
    },
    close(): void {
      if (closed) return;
      closed = true;
      buffered.length = 0;
      bufferedBytes = 0;
      rejectWaiters(new BoundedAsyncQueueError('closed'));
    },
  });
}
