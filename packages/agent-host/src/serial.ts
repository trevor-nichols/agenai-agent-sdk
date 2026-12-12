// ------------------------------------------------------------------------------------------------
//                serial.ts - One-at-a-time ownership of operations on one resource - Dependencies: none
// ------------------------------------------------------------------------------------------------

export interface SerialQueue {
  /** Work: runs `task` after every entry queued before it has settled; the entry owns its work until `task` settles. */
  readonly run: <Value>(task: () => Promise<Value>) => Promise<Value>;
  /**
   * Teardown: dispatches `teardown` in this tick, so work queued before it that only the teardown releases cannot hold
   * it back, then joins every earlier entry and runs `task`. A teardown that fails rejects at once, without joining the
   * work it did not release, which stays owned for the next recovery. A teardown caller has no other way to join the queue.
   */
  readonly recover: <Value>(teardown: () => Promise<unknown>, task: () => Promise<Value>) => Promise<Value>;
  /** Whether an entry is running or waiting. */
  readonly busy: () => boolean;
}

export function createSerialQueue(): SerialQueue {
  let tail: Promise<void> = Promise.resolve();
  let entries = 0;
  const run = <Value>(task: () => Promise<Value>): Promise<Value> => {
    entries += 1;
    const entry = tail.then(task).finally(() => { entries -= 1; });
    tail = entry.then(() => undefined, () => undefined);
    return entry;
  };
  return Object.freeze({
    run,
    recover<Value>(teardown: () => Promise<unknown>, task: () => Promise<Value>): Promise<Value> {
      let dispatched: Promise<unknown>;
      try { dispatched = Promise.resolve(teardown()); } catch (error) { dispatched = Promise.reject(error); }
      const released = dispatched.then(() => true, () => false);
      const joined = run(async () => (await released ? task() : undefined as never));
      joined.catch(() => undefined);
      return dispatched.then(() => joined);
    },
    busy: () => entries > 0,
  });
}

/** Settles when every teardown has, and rejects with the first that fails while the others still run. */
export const firstFailure = (teardowns: readonly Promise<unknown>[]) => new Promise<void>((resolve, reject) => {
  let left = teardowns.length;
  if (left === 0) return resolve();
  for (const teardown of teardowns) void teardown.then(() => { if ((left -= 1) === 0) resolve(); }, reject);
});
