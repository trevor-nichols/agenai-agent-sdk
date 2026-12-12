// ------------------------------------------------------------------------------------------------
//                ingressQueue.ts - Ordered ingress and backpressure for a connection
// ------------------------------------------------------------------------------------------------

export interface OpenCodeIngressLimits {
  readonly maximumItems: number;
  /** Output held while the credential set is refreshed, bounded apart from ingress (`OPENCODE_HELD_OUTPUT_ITEMS`). */
  readonly maximumHeldItems?: number;
  /** The same bound in bytes (`OPENCODE_HELD_OUTPUT_BYTES`). */
  readonly maximumHeldBytes?: number;
}

type Step<T> = () => T | undefined | Promise<T | undefined>;
type Entry<T> = {
  readonly sequence: number;
  readonly native: boolean;
  state: { kind: 'step'; run: Step<T> } | { kind: 'waiting' } | { kind: 'ready'; value: T | undefined } | { kind: 'failed'; error: unknown };
};

/** The serial writer waits at the frame bound. A selective reader leaves unmatched entries in their original slots. */
export function createOpenCodeIngressQueue<T>(limits: OpenCodeIngressLimits) {
  const entries: Entry<T>[] = [];
  let count = 0;
  let sequence = 0;
  let change = Promise.withResolvers<void>();
  let capacity = Promise.withResolvers<void>();
  let pressure = new AbortController();
  let reader: { readonly at: () => number } | undefined;

  const changed = () => { change.resolve(); change = Promise.withResolvers<void>(); };

  function append(run: Step<T>, native: boolean): void {
    entries.push({ sequence: ++sequence, native, state: { kind: 'step', run } });
    if (native && ++count >= limits.maximumItems) pressure.abort();
    changed();
  }

  function remove(index: number, entry: Entry<T>): void {
    entries.splice(index, 1);
    if (entry.native && --count < limits.maximumItems && pressure.signal.aborted) {
      pressure = new AbortController();
      capacity.resolve();
      capacity = Promise.withResolvers<void>();
    }
  }

  function resolve(entry: Entry<T>): void {
    if (entry.state.kind !== 'step') return;
    try {
      const value = entry.state.run();
      if (value instanceof Promise) {
        entry.state = { kind: 'waiting' };
        void value.then(
          (resolved) => { entry.state = { kind: 'ready', value: resolved }; changed(); },
          (error: unknown) => { entry.state = { kind: 'failed', error }; changed(); },
        );
      } else entry.state = { kind: 'ready', value };
    } catch (error) {
      entry.state = { kind: 'failed', error };
    }
  }

  return Object.freeze({
    /** Records a native frame at arrival and pauses the writer before reading another when all slots are occupied. */
    write(run: Step<T>): void | Promise<void> {
      append(run, true);
      if (pressure.signal.aborted) return capacity.promise;
    },
    notify(run: Step<T>): void { append(run, false); },
    /**
     * A notice ahead of everything the attached reader has yet to read, taking no slot: at its cursor, past the entries
     * it skipped and left for the next reader; with none attached, ahead of everything queued.
     */
    notifyAhead(run: Step<T>): void {
      entries.splice(reader?.at() ?? 0, 0, { sequence: 0, native: false, state: { kind: 'step', run } });
      changed();
    },
    /**
     * Items a reader took and did not deliver, handed back in order ahead of everything queued, for the next reader. They
     * were already read off ingress, so they take none of its slots: arrival keeps reading between readers.
     */
    restore(values: readonly T[]): void {
      if (values.length === 0) return;
      entries.unshift(...values.map((value): Entry<T> => ({ sequence: 0, native: false, state: { kind: 'ready', value } })));
      changed();
    },
    backpressure: () => pressure.signal,
    attach(accepts?: (value: T) => boolean) {
      if (reader) throw new Error('opencode_ingress_reader_active');
      let index = 0;
      const cursor = { at: () => index };
      reader = cursor;

      function poll(through = Infinity): T | undefined {
        if (reader !== cursor) throw new Error('opencode_ingress_reader_detached');
        for (let entry = entries[index]; entry && entry.sequence <= through; entry = entries[index]) {
          resolve(entry);
          if (entry.state.kind === 'waiting' || entry.state.kind === 'step') return undefined;
          if (entry.state.kind === 'failed') {
            remove(index, entry);
            throw entry.state.error;
          }
          const { value } = entry.state;
          if (value !== undefined && accepts && !accepts(value)) {
            index += 1;
            continue;
          }
          remove(index, entry);
          if (value !== undefined) return value;
        }
        return undefined;
      }

      function next(signal?: AbortSignal): Promise<T>;
      function next(signal: AbortSignal | undefined, yieldAtBound: true): Promise<T | undefined>;
      async function next(signal?: AbortSignal, yieldAtBound = false): Promise<T | undefined> {
        for (;;) {
          const seen = change.promise;
          const value = poll();
          if (value !== undefined) return value;
          signal?.throwIfAborted();
          if (yieldAtBound && pressure.signal.aborted) return undefined;
          if (!signal) {
            await seen;
            continue;
          }
          const abort = Promise.withResolvers<void>();
          const onAbort = () => abort.resolve();
          signal.addEventListener('abort', onAbort, { once: true });
          try {
            await Promise.race([seen, abort.promise]);
          } finally {
            signal.removeEventListener('abort', onAbort);
          }
        }
      }

      return Object.freeze({
        /** Flushes the entries already accepted when the consumer begins teardown. */
        async *drain(): AsyncIterable<T> {
          const through = sequence;
          for (;;) {
            const seen = change.promise;
            const value = poll(through);
            if (value !== undefined) yield value;
            else if (entries[index] && entries[index].sequence <= through) await seen;
            else return;
          }
        },
        next: (signal?: AbortSignal) => next(signal),
        nextWhileReadable: (signal?: AbortSignal) => next(signal, true),
        detach(): void {
          if (reader !== cursor) return;
          reader = undefined;
          changed();
        },
      });
    },
  });
}
