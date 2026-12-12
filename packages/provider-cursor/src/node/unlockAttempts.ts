// ------------------------------------------------------------------------------------------------
//                unlockAttempts.ts - Passphrase attempts on declared encrypted keys, off the event loop
// ------------------------------------------------------------------------------------------------

import { Worker } from 'node:worker_threads';

// A key derivation (scrypt, a high PBKDF2 count) can take tens of milliseconds or more per
// attempt, so attempts run in a worker thread, start only after the store reads in flight
// have learned their values, and run to the last candidate in the background. The bound
// limits only how long a publication waits for them.
const waitTimeoutMs = 1_000;
const attempt = `
const { parentPort } = require('node:worker_threads');
const { createPrivateKey } = require('node:crypto');
parentPort.on('message', ({ blocks, open, passphrases }) => {
  const remaining = new Set(open);
  for (const passphrase of passphrases) {
    for (const index of remaining) {
      try {
        const key = createPrivateKey({ key: blocks[index], format: 'pem', passphrase });
        remaining.delete(index);
        parentPort.postMessage({ index, opened: key.export({ type: 'pkcs8', format: 'pem' }) });
      } catch {}
    }
    if (remaining.size === 0) break;
  }
  parentPort.postMessage({ done: true });
});`;

export function createUnlockAttempts(blocks: readonly string[], opened: (pem: string) => void) {
  const tried = new Set<string>();
  const unopened = new Set(blocks.keys());
  let queue: string[] = [];
  let reads = 0;
  let thread: Worker | undefined;
  let closed = false;
  // A worker that cannot start or fails leaves its candidates untried for good.
  let failed = false;
  const waiters = new Set<(complete: boolean) => void>();

  const busy = () => !closed && !failed && unopened.size > 0 && (thread !== undefined || queue.length > 0);

  function settle() {
    if (busy()) return;
    for (const waiter of [...waiters]) waiter(!closed && !failed);
  }

  function flush() {
    if (closed || failed || thread || reads > 0) return settle();
    if (unopened.size === 0) queue = [];
    if (queue.length === 0) return settle();
    // Candidates run in the order they were offered, declared values first.
    const passphrases = queue;
    queue = [];
    let worker: Worker;
    try { worker = new Worker(attempt, { eval: true, execArgv: [] }); } catch { failed = true; return settle(); }
    thread = worker;
    let ended = false;
    const end = (finished: boolean) => {
      if (ended) return;
      ended = true;
      if (!finished) failed = true;
      // The next run starts only once this thread has exited, so one runs at a time.
      void worker.terminate().finally(() => {
        if (thread === worker) thread = undefined;
        flush();
      });
    };
    worker.on('message', (message: { index?: unknown; opened?: unknown; done?: unknown }) => {
      // A key the round opened stays protected however the round ended.
      if (typeof message.index === 'number' && typeof message.opened === 'string' && unopened.delete(message.index)) opened(message.opened);
      if (message.done === true) end(true);
    });
    worker.on('error', () => end(false));
    worker.on('exit', () => end(false));
    // A 'message' listener refs the worker again, so it is unref'd last and never keeps the
    // process alive.
    worker.unref();
    worker.postMessage({ blocks, open: [...unopened], passphrases });
  }

  return {
    // Every protected value is a candidate passphrase, as given and trimmed: a passphrase
    // file's trailing newline is not part of it. Returns whether any candidate was new.
    offer(candidates: Iterable<string>) {
      if (closed || unopened.size === 0) return false;
      const before = queue.length;
      for (const candidate of candidates) for (const passphrase of new Set([candidate, candidate.trim()])) {
        if (!passphrase || passphrase.includes('\n') || tried.has(passphrase)) continue;
        tried.add(passphrase);
        queue.push(passphrase);
      }
      const added = queue.length > before;
      flush();
      return added;
    },
    // A store read in flight; attempts wait until every one has learned its values.
    reading() {
      reads++;
      let done = false;
      return () => {
        if (done) return;
        done = true;
        reads--;
        flush();
      };
    },
    // Settles once every attempt queued or running has run, or after the bound from now, or
    // when the waiter's signal aborts, with whether they all ran. Attempts cut off by the
    // bound go on in the background.
    pending(signal?: AbortSignal): Promise<boolean> | undefined {
      if (!busy() || signal?.aborted) return undefined;
      const result = Promise.withResolvers<boolean>();
      const timer = setTimeout(() => waiter(false), waitTimeoutMs);
      const abandon = () => waiter(false);
      const waiter = (complete: boolean) => {
        clearTimeout(timer);
        waiters.delete(waiter);
        signal?.removeEventListener('abort', abandon);
        result.resolve(complete);
      };
      waiters.add(waiter);
      signal?.addEventListener('abort', abandon, { once: true });
      return result.promise;
    },
    get failed() { return failed; },
    close() {
      closed = true;
      queue = [];
      void thread?.terminate();
      thread = undefined;
      settle();
    },
  };
}
