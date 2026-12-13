// ------------------------------------------------------------------------------------------------
//                ingress.ts - Session ownership and arrival order of native observations
// ------------------------------------------------------------------------------------------------

import { cursorDeltaUpdate, record } from './native.js';

export type CursorObservation =
  | { kind: 'delta' | 'late' | 'connection' | 'message' | 'follow-up'; value: unknown }
  | { kind: 'diagnostic'; value: string }
  | { kind: 'cancel' };
type Reader = {
  learn(observation: CursorObservation): void;
  ready(observation: CursorObservation): boolean;
  holdPublication?(observation: CursorObservation, bytes: number): 'retained' | 'released' | undefined;
  publish(observation: CursorObservation): void | Promise<void>;
  limits: { bytes: number; items: number };
};
type Write = { observation: CursorObservation; bytes: number; receipt: PromiseWithResolvers<void> };

export function createCursorIngress() {
  const queued: Write[] = [];
  let buffered = 0;
  let reader: Reader | undefined;
  let latest: Reader | undefined;
  let draining = false;
  let restoring = false;
  let paused: Promise<void> | undefined;
  let closing = false;
  let closed = false;
  let ending = false;

  function enqueue(observation: CursorObservation) {
    const receipt = Promise.withResolvers<void>();
    const bytes = observation.kind === 'cancel' ? 0 : Buffer.byteLength(JSON.stringify(observation));
    if (!reader && queued.length < 128 && buffered + bytes <= 512 * 1024) receipt.resolve();
    queued.push({ observation, bytes, receipt });
    buffered += bytes;
    return receipt.promise;
  }

  function drain(): void | Promise<void> {
    if (draining || restoring || !reader) return paused;
    draining = true;
    try {
      while (queued.length) {
        const next = queued[0]!;
        const hold = reader.holdPublication?.(next.observation, next.bytes);
        if (hold === 'released') continue;
        if (hold === 'retained') {
          queued.shift();
          buffered -= next.bytes;
          next.receipt.resolve();
          continue;
        }
        if (paused) return paused;
        if (!ending && !reader.ready(next.observation) &&
          queued.length < reader.limits.items && buffered < reader.limits.bytes) {
          // Identity can only be resolved by a later native observation.
          // Acknowledge admission so Cursor can produce it.
          for (const waiting of queued) waiting.receipt.resolve();
          break;
        }
        queued.shift();
        buffered -= next.bytes;
        const paced = reader.publish(next.observation);
        next.receipt.resolve(paced);
        if (paced) {
          paused = paced.then(() => {
            paused = undefined;
            return drain();
          });
          return paused;
        }
      }
    } finally { draining = false; }
  }

  return {
    post(observation: CursorObservation, diagnostics: readonly string[] = []) {
      if (closed) return;
      let accept = true;
      if (observation.kind === 'late') {
        const update = cursorDeltaUpdate(observation.value);
        accept = update.type === 'tool-call-delta'
          || (update.type === 'tool-call-completed' && record(update.toolCall).type === 'task');
      }
      let receipt: Promise<void> | undefined;
      for (const value of diagnostics) receipt = enqueue({ kind: 'diagnostic', value });
      if (accept) {
        receipt = enqueue(observation);
        reader?.learn(observation);
      }
      drain();
      return receipt;
    },
    // Restored observations go ahead of everything queued, except earlier restored
    // observations `behind` still names, which arrived first.
    restorePublication(held: readonly { observation: CursorObservation; bytes: number }[], warn: () => void,
      behind?: (observation: CursorObservation) => boolean) {
      const restored = held.map(({ observation, bytes }) => {
        const receipt = Promise.withResolvers<void>();
        receipt.resolve();
        buffered += bytes;
        return { observation, bytes, receipt };
      });
      let at = 0;
      while (behind && at < queued.length && behind(queued[at]!.observation)) at++;
      queued.splice(at, 0, ...restored);
      // A diagnostic can synchronously interrupt and cause new callbacks.
      // Those observations append after the restored frames and warning.
      restoring = true;
      try { warn(); }
      finally { restoring = false; }
      return drain();
    },
    read(accept: Reader) {
      reader = latest = accept;
      ending = closing;
      for (const entry of queued) reader.learn(entry.observation);
      return drain();
    },
    drain,
    finish() {
      ending = true;
      return drain();
    },
    retire() {
      drain();
      if (!closing) reader = undefined;
    },
    beginClose(idle: boolean) {
      closing = true;
      ending = true;
      if (idle) {
        reader = latest;
        for (const entry of queued) reader?.learn(entry.observation);
      }
      drain();
    },
    async close() {
      closed = true;
      ending = true;
      reader = latest;
      await drain();
      reader = latest = undefined;
    },
  };
}

export type CursorIngress = ReturnType<typeof createCursorIngress>;
