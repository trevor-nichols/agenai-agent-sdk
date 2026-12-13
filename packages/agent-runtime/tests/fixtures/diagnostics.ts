// ------------------------------------------------------------------------------------------------
//                diagnostics.ts - Collect runtime diagnostics and await an exact report
// ------------------------------------------------------------------------------------------------

import { channel } from "node:diagnostics_channel";
import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

export const ACKNOWLEDGEMENT_CHANNEL = "agen-ai:agent-runtime:acknowledgement-observer";

export function collectDiagnostics(channelName: string) {
  const diagnostics = channel(channelName);
  const messages: unknown[] = [];
  const waiters = new Set<(message: unknown) => void>();
  const record = (message: unknown) => {
    messages.push(message);
    for (const notify of waiters) notify(message);
  };
  diagnostics.subscribe(record);

  return {
    messages,
    stop: () => diagnostics.unsubscribe(record),
    // After receipt or operation settlement, drain queued immediates before counting deliveries.
    // A publisher still waiting on loader work can deliver after this boundary.
    drainQueuedDelivery: () => setImmediate(),
    async waitFor(expected: Readonly<Record<string, unknown>>) {
      const matches = (message: unknown) => isDeepStrictEqual(message, expected);
      if (messages.some(matches)) return;

      const delivered = Promise.withResolvers<void>();
      const notify = (message: unknown) => { if (matches(message)) delivered.resolve(); };
      waiters.add(notify);
      const watchdog = setTimeout(() => {
        delivered.reject(new Error(`Missing runtime diagnostic on ${channelName}: ${JSON.stringify(expected)}`));
      }, 5_000);
      try { await delivered.promise; }
      finally { clearTimeout(watchdog); waiters.delete(notify); }
    },
  };
}
