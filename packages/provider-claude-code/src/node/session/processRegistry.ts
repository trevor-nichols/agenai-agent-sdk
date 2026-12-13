// ------------------------------------------------------------------------------------------------
//                processRegistry.ts - Every Claude Code process an instance starts, from spawn to its observed end (checklist 7)
// ------------------------------------------------------------------------------------------------
// Each process owner registers a process when it starts it; the entry leaves only once its group is confirmed ended. A stop that
// could not be confirmed keeps its entry, so the next close or dispose stops it again, never taking it as done. Dispose waits until
// the registry is empty, reading it again after every wait, so a process that a close it joined starts or ends late is waited for too.

export interface ClaudeCodeProcessRegistry {
  /** Registers a started process; `ended` reports its owner's stop: true once its group is confirmed ended. */
  readonly add: (stop: () => Promise<boolean>) => Readonly<{ ended: (confirmed: boolean) => void }>;
  /** How many processes are still registered. */
  readonly size: () => number;
  /**
   * Resolves once no process is left: each one its owner could not confirm ended is stopped again, up to `attempts` times in this call;
   * one still unconfirmed after that is reported and no longer waited for here. It stays registered, so a later call stops it again.
   * With `during` (work that may still start processes), it starts stopping at once and resolves only once that work has settled too,
   * and never while a stop it started is still running.
   */
  readonly settled: (input?: SettledInput) => Promise<void>;
}

type SettledInput = Readonly<{ attempts?: number; unconfirmed?: () => void; during?: Promise<unknown> }>;

interface Entry {
  readonly stop: () => Promise<boolean>;
  failed: boolean;
  stopping: boolean;
}

export function createClaudeCodeProcessRegistry(): ClaudeCodeProcessRegistry {
  const entries = new Set<Entry>();
  const waiters = new Set<() => void>();
  /** Stops of this registry's own still running, an entry's included after its owner confirmed it ended: pending until they settle. */
  let running = 0;
  const changed = () => {
    for (const resolve of [...waiters]) resolve();
    waiters.clear();
  };

  async function retry(entry: Entry): Promise<void> {
    entry.stopping = true;
    running += 1;
    const confirmed = await entry.stop().catch(() => false);
    running -= 1;
    entry.stopping = false;
    if (confirmed) entries.delete(entry);
    else entry.failed = true;
    changed();
  }

  return Object.freeze({
    add(stop: () => Promise<boolean>) {
      const entry: Entry = { stop, failed: false, stopping: false };
      entries.add(entry);
      changed();
      return Object.freeze({
        ended(confirmed: boolean) {
          if (confirmed) entries.delete(entry);
          else entry.failed = true;
          changed();
        },
      });
    },
    size: () => entries.size,
    async settled({ attempts = 3, unconfirmed, during }: SettledInput = {}) {
      const tried = new Map<Entry, number>();
      const reported = new Set<Entry>();
      let joined = during === undefined;
      void during?.then(() => undefined, () => undefined).then(() => { joined = true; changed(); });
      for (;;) {
        const waiting = [...entries].filter((entry) => !reported.has(entry));
        for (const entry of waiting) {
          if (!entry.failed || entry.stopping) continue;
          const count = tried.get(entry) ?? 0;
          if (count < attempts) {
            tried.set(entry, count + 1);
            entry.failed = false;
            void retry(entry);
          } else {
            reported.add(entry);
            unconfirmed?.();
          }
        }
        if (joined && running === 0 && [...entries].every((entry) => reported.has(entry))) return;
        await new Promise<void>((resolve) => { waiters.add(resolve); });
      }
    },
  });
}
