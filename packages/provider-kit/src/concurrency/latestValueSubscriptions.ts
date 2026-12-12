// ------------------------------------------------------------------------------------------------
//                latestValueSubscriptions.ts - Bounded coalesced asynchronous state delivery
// ------------------------------------------------------------------------------------------------

import { createBoundedAsyncQueue } from './boundedAsyncQueue.js';

export function createLatestValueSubscriptions<T>(input: {
  readonly current: () => T | null;
  readonly maximumSubscribers: number;
}) {
  if (!Number.isSafeInteger(input.maximumSubscribers) || input.maximumSubscribers < 1) {
    throw new TypeError('Latest-value subscriber capacity must be a positive safe integer.');
  }
  const current = input.current;
  const subscribers = new Map<ReturnType<typeof createBoundedAsyncQueue<T>>, () => void>();
  let closed = false;

  return Object.freeze({
    publish(state: T): void {
      for (const subscriber of subscribers.keys()) {
        subscriber.poll();
        subscriber.push(state);
      }
    },
    observe(signal: AbortSignal): AsyncIterable<T> {
      return {
        [Symbol.asyncIterator]() {
          let queue: ReturnType<typeof createBoundedAsyncQueue<T>> | null = null;
          let stopped = false;
          let pending = false;
          const close = (): void => {
            stopped = true;
            signal.removeEventListener('abort', close);
            if (queue) {
              subscribers.delete(queue);
              queue.close();
            }
          };
          return {
            async next(): Promise<IteratorResult<T>> {
              if (pending) throw new TypeError('Concurrent latest-value subscriber reads are not supported.');
              if (closed || stopped || signal.aborted) {
                close();
                return { done: true, value: undefined };
              }
              if (!queue) {
                if (subscribers.size >= input.maximumSubscribers) {
                  throw new Error('Latest-value subscriber capacity exceeded.');
                }
                queue = createBoundedAsyncQueue<T>({ maximumItems: 1 });
                subscribers.set(queue, close);
                signal.addEventListener('abort', close, { once: true });
                const initial = current();
                if (initial !== null) return { done: false, value: initial };
              }
              pending = true;
              try {
                const value = await queue.next(signal);
                if (closed || stopped || signal.aborted) return { done: true, value: undefined };
                return { done: false, value: current() ?? value };
              } catch (error) {
                if (!closed && !stopped && !signal.aborted) throw error;
                return { done: true, value: undefined };
              } finally {
                pending = false;
                if (closed || stopped || signal.aborted) close();
              }
            },
            async return(): Promise<IteratorResult<T>> {
              close();
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
    close(): void {
      closed = true;
      for (const close of subscribers.values()) close();
      subscribers.clear();
    },
  });
}
