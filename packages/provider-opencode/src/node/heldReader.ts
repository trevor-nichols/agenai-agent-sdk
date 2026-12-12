// ------------------------------------------------------------------------------------------------
//                heldReader.ts - The ingress reader keeps taking what arrives while publication waits (items 3, 4, 6)
// ------------------------------------------------------------------------------------------------

type Item = Readonly<{ kind: string }>;

export interface OpenCodeQueueReader<T extends Item> {
  readonly next: (signal?: AbortSignal) => Promise<T>;
  readonly nextWhileReadable: (signal?: AbortSignal) => Promise<T | undefined>;
  readonly drain: () => AsyncIterable<T>;
}

export interface OpenCodeHeldReader<T extends Item> extends OpenCodeQueueReader<T> {
  /** What the reader took and has not returned, in order, now no longer its own: the next reader gets it. */
  readonly release: () => readonly T[];
  /** `item` ahead of what the reader holds, when it holds anything (a notice about that held output); false otherwise. */
  readonly precede: (item: T) => boolean;
}

/**
 * The next item to map. While the credential set is refreshed (`refreshed`), whatever OpenCode sends is taken off the
 * ingress queue as it arrives and held, so arrival keeps reading native events into its records; held items are
 * returned in order once the refresh ends. Held output has its own bounds, apart from ingress, in items (`limit`) and in
 * bytes (`byteLimit`, each item's `size`): reaching either ends the wait as its time bound would (`overflowed`), so
 * output leaves with the set as it stands.
 */
export function createOpenCodeHeldReader<T extends Item>(input: {
  readonly reader: OpenCodeQueueReader<T>;
  readonly observed: <U extends T | undefined>(item: U) => U;
  readonly refreshed?: () => Promise<void> | undefined;
  readonly overflowed?: () => void;
  readonly limit: number;
  readonly byteLimit?: number;
  readonly size?: (item: T) => number;
}): OpenCodeHeldReader<T> {
  const { reader } = input;
  /** Items taken off the ingress queue while a refresh was in flight, in order: their slots went back to arrival. */
  const held: T[] = [];
  let bytes = 0;
  const size = (item: T | undefined) => (item === undefined ? 0 : input.size?.(item) ?? 0);
  const hold = (item: T) => { bytes += size(item); held.push(item); };
  /** What leaves the hold is no longer counted against it. */
  const observed = <U extends T | undefined>(item: U): U => { bytes = Math.max(0, bytes - size(item)); return input.observed(item); };
  const full = () => held.length >= input.limit || (input.byteLimit !== undefined && bytes >= input.byteLimit);
  async function take<U extends T | undefined>(read: () => Promise<U>, signal?: AbortSignal): Promise<U> {
    for (;;) {
      if (full()) input.overflowed?.();
      const refresh = input.refreshed?.();
      if (!refresh) {
        if (held.length) return observed(held.shift() as U);
        const item = await read();
        if (item?.kind !== 'event' || !input.refreshed?.()) return input.observed(item);
        hold(item);
        continue;
      }
      const ended = new AbortController();
      void refresh.then(() => ended.abort());
      try {
        hold(await reader.next(signal ? AbortSignal.any([signal, ended.signal]) : ended.signal));
      } catch (error) {
        if (!ended.signal.aborted || signal?.aborted) throw error;
      }
    }
  }
  return Object.freeze({
    next: (signal?: AbortSignal) => take(() => reader.next(signal), signal),
    nextWhileReadable: (signal?: AbortSignal) => take(() => reader.nextWhileReadable(signal), signal),
    async *drain() {
      if (held.length) await input.refreshed?.();
      while (held.length) yield observed(held.shift()!);
      for await (const item of reader.drain()) {
        if (item.kind === 'event') await input.refreshed?.();
        yield input.observed(item);
      }
    },
    release: () => { bytes = 0; return held.splice(0); },
    precede(item: T) {
      if (held.length === 0) return false;
      bytes += size(item);
      held.unshift(item);
      return true;
    },
  });
}
