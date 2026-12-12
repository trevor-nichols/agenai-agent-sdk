// ------------------------------------------------------------------------------------------------
//                latches.ts - Native operations held until the enumerator releases each with one value
// ------------------------------------------------------------------------------------------------

export interface Latch {
  readonly kind: string;
  /** The kind, numbered from its second instance (`cancel`, `cancel#2`), so a sequence names each operation. */
  readonly label: string;
  readonly values: readonly string[];
  readonly release: (value: string) => void;
  /** Set once the operation's signal aborted: a contract-keeping provider settles it then. */
  aborted: boolean;
}

/** Every native operation waits here; the logical clock advances once per release, so outcomes can be ordered. */
export function createLatches() {
  let clock = 0;
  const pending: Latch[] = [];
  const counts = new Map<string, number>();
  return {
    pending,
    now: () => clock,
    advance: () => { clock += 1; },
    /** Holds a native operation until one of `values` is released; `signal` marks it aborted when it aborts. */
    hold<Value extends string>(kind: string, values: readonly Value[], signal?: AbortSignal): Promise<Value> {
      const count = (counts.get(kind) ?? 0) + 1;
      counts.set(kind, count);
      return new Promise<Value>((resolve) => {
        const latch: Latch = { kind, label: count === 1 ? kind : `${kind}#${count}`, values, aborted: signal?.aborted === true,
          release: (value) => {
            pending.splice(pending.indexOf(latch), 1);
            clock += 1;
            resolve(value as Value);
          } };
        signal?.addEventListener("abort", () => { latch.aborted = true; }, { once: true });
        pending.push(latch);
      });
    },
    find: (label: string) => pending.find((latch) => latch.label === label),
  };
}

export type Latches = ReturnType<typeof createLatches>;

/** The release events the pending operations offer, one per value. */
export const releases = (latches: Latches) => latches.pending.flatMap((latch) => latch.values.map((value) => `${latch.label}=${value}`));

/** Applies a release event; returns false when the event is not one. */
export function applyRelease(latches: Latches, event: string): boolean {
  const separator = event.indexOf("=");
  if (separator < 0) return false;
  const latch = latches.find(event.slice(0, separator));
  if (latch === undefined) throw new Error(`No pending ${event.slice(0, separator)}.`);
  latch.release(event.slice(separator + 1));
  return true;
}

export async function settle(): Promise<void> {
  for (let round = 0; round < 24; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}
