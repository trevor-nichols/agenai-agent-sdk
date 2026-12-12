// ------------------------------------------------------------------------------------------------
//                probeLedger.ts - Every probe process an instance starts, owned from spawn until it closes - Dependencies: client
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerClient } from './client.js';

/** An instance owns each probe it starts. A probe whose close failed stays owned, and dispose closes or retries it. */
export interface CodexProbeLedger {
  /** Called before spawn: a disposed instance starts no probe. */
  readonly assertOpen: () => void;
  readonly own: (client: CodexAppServerClient) => void;
  /** Closes the probe; a failed close leaves it for dispose. */
  readonly release: (client: CodexAppServerClient) => Promise<void>;
  /** Stops every probe running now, still admitting new ones; one whose stop fails stays owned for `dispose`. */
  readonly stopRunning: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

export function createCodexProbeLedger(): CodexProbeLedger {
  const owned = new Set<CodexAppServerClient>();
  let disposed = false;
  const close = async (client: CodexAppServerClient) => {
    await client.close();
    owned.delete(client);
  };
  return Object.freeze<CodexProbeLedger>({
    assertOpen() {
      if (disposed) throw new Error('Codex provider instance is disposed.');
    },
    own(client) {
      owned.add(client);
      // A probe that started as disposal began is stopped at once, and stays owned until it closes.
      if (disposed) void close(client).catch(() => undefined);
    },
    async release(client) {
      await close(client).catch(() => undefined);
    },
    async stopRunning() {
      await Promise.allSettled([...owned].map(close));
    },
    async dispose() {
      disposed = true;
      const failures: unknown[] = [];
      for (const tried = new Set<CodexAppServerClient>(); [...owned].some((client) => !tried.has(client));) {
        const round = [...owned].filter((client) => !tried.has(client));
        for (const client of round) tried.add(client);
        const results = await Promise.allSettled(round.map(close));
        failures.push(...results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []));
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Codex probe cleanup failed.');
    },
  });
}
