// ------------------------------------------------------------------------------------------------
//                ledger.ts - Everything an instance still owes: its processes and every piece of cleanup work (checklist 7)
// ------------------------------------------------------------------------------------------------
// One ledger per instance. Each process is registered from its spawn until its group is confirmed ended (the process
// registry); every other piece of cleanup work (a close, an opening, a read, a restore's receipt) is registered while it
// runs. Work that rejects, or that returns owing cleanup, is owed. Cleanup is complete only when nothing is pending,
// nothing settled owed, and every process the instance started was confirmed ended.

import type { ClaudeCodeCleanup } from './core.js';
import { createClaudeCodeProcessRegistry, type ClaudeCodeProcessRegistry } from './processRegistry.js';

export interface ClaudeCodeLedger {
  readonly processes: ClaudeCodeProcessRegistry;
  /** Registers `work` until it settles; a rejection, or a `{ cleanup: 'owed' }` result, leaves it owed. Returns `work`. */
  readonly owe: <Value>(name: string, work: Promise<Value>) => Promise<Value>;
  /** The work still running. */
  readonly pending: () => readonly Promise<unknown>[];
  /** The names of work that settled owed since the last call, which clears them. */
  readonly takeOwed: () => readonly string[];
  /** Settles once any work is registered or settles. */
  readonly changed: () => Promise<void>;
}

const owing = (value: unknown) => (value as Partial<ClaudeCodeCleanup> | undefined)?.cleanup === 'owed';

export function createClaudeCodeLedger(processes: ClaudeCodeProcessRegistry = createClaudeCodeProcessRegistry()): ClaudeCodeLedger {
  const running = new Set<Promise<unknown>>();
  let owed: string[] = [];
  const waiters: (() => void)[] = [];
  const notify = () => { for (const resolve of waiters.splice(0)) resolve(); };
  return Object.freeze({
    processes,
    owe<Value>(name: string, work: Promise<Value>): Promise<Value> {
      const watched = work.then((value) => { if (owing(value)) owed.push(name); }, () => { owed.push(name); })
        .finally(() => { running.delete(watched); notify(); });
      running.add(watched);
      notify();
      return work;
    },
    pending: () => [...running],
    takeOwed() {
      const taken = owed;
      owed = [];
      return taken;
    },
    changed: () => new Promise<void>((resolve) => { waiters.push(resolve); }),
  });
}
