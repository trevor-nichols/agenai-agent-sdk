// ------------------------------------------------------------------------------------------------
//                ancestry.ts - OpenCode session placement waits, independent of queued events
// ------------------------------------------------------------------------------------------------

import { OPENCODE_ATTRIBUTION_WAIT_MS, type OpenCodeSessionPlacement } from './requestAttribution.js';

const RETRY_DELAYS_MS = [100, 400, 1_600];

/** What a native lookup learned. */
export type OpenCodePlacement = Exclude<OpenCodeSessionPlacement, 'released'>;
type Decision = Exclude<OpenCodeSessionPlacement, 'unknown'>;

interface Search {
  readonly result: PromiseWithResolvers<Decision>;
  readonly deadline: NodeJS.Timeout;
  attempt: number;
  retry?: NodeJS.Timeout;
  looking?: Promise<void>;
}

/**
 * Shares a session's placement wait among its ingress entries. The wait starts at its first event, so a full queue
 * does not need another native frame to unblock it. A timed-out search releases its slots for unattributed routing.
 */
export function createOpenCodeAncestry(input: {
  readonly locate: (sessionId: string) => Promise<OpenCodePlacement>;
  readonly place: (sessionId: string, decision: Decision) => void;
}) {
  const searches = new Map<string, Search>();
  let stopped = false;

  function finish(sessionId: string, decision: Decision): void {
    const search = searches.get(sessionId);
    if (search) {
      searches.delete(sessionId);
      clearTimeout(search.deadline);
      clearTimeout(search.retry);
      search.result.resolve(decision);
    }
    input.place(sessionId, decision);
  }

  function look(sessionId: string, search: Search): Promise<void> {
    clearTimeout(search.retry);
    return search.looking ??= input.locate(sessionId).then((placement) => {
      search.looking = undefined;
      if (placement !== 'unknown') {
        finish(sessionId, placement);
      } else if (!stopped && searches.get(sessionId) === search) {
        const delay = RETRY_DELAYS_MS[Math.min(search.attempt, RETRY_DELAYS_MS.length - 1)];
        search.attempt += 1;
        search.retry = setTimeout(() => void look(sessionId, search), delay).unref();
      }
    });
  }

  return Object.freeze({
    wait(sessionId: string): Promise<Decision> {
      let search = searches.get(sessionId);
      if (!search) {
        search = { result: Promise.withResolvers<Decision>(), attempt: 0,
          deadline: setTimeout(() => finish(sessionId, 'released'), OPENCODE_ATTRIBUTION_WAIT_MS).unref() };
        searches.set(sessionId, search);
        if (!stopped) void look(sessionId, search);
      }
      return search.result.promise;
    },
    place: finish,
    /** Refreshes known waits for teardown, bounded by their existing deadline. */
    async resolve(): Promise<boolean> {
      const active = [...searches];
      await Promise.all(active.map(([sessionId, search]) => Promise.race([look(sessionId, search), search.result.promise])));
      return searches.size === 0;
    },
    /** Stops background retry traffic. Existing delivery slots can still resolve or reach their deadline. */
    stop(): void {
      stopped = true;
      for (const search of searches.values()) clearTimeout(search.retry);
    },
  });
}
