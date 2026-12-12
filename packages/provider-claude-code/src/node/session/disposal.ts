// ------------------------------------------------------------------------------------------------
//                disposal.ts - An instance's disposal: one attempt at a time over its owed-work ledger, by its own deadline (checklist 7)
// ------------------------------------------------------------------------------------------------
// Built on the one cleanup owner (cleanup.ts): a disposal's attempt is published before the instance's abort runs its listeners, so a
// disposal one of them starts joins it.
// The attempt closes every session whose cleanup is not complete (each close owed work in the instance's ledger, which runs its
// restores before it stops Claude Code), joins every opening, read and receipt the ledger holds, and has the process registry
// stop again each process whose stop failed while any of that work is pending. A step that fails (a read that rejects, a close
// that returns owed) is owed work, never the end of disposal. The seal is one synchronous step: it finds nothing pending,
// decides the outcome from the ledger and, only when nothing is owed, ends admission. Each call returns by its own deadline;
// the attempt goes on owned and observed past it, and a call after an owed attempt starts the next.

import { CLAUDE_CODE_CLEANUP_COMPLETED, CLAUDE_CODE_CLEANUP_OWED, createClaudeCodeCleanupOwner } from './cleanup.js';
import type { ClaudeCodeCleanup } from './core.js';
import type { ClaudeCodeLedger } from './ledger.js';

export interface ClaudeCodeDisposalInput {
  /** Everything the instance owes: its processes, and the openings, closes, reads and receipts registered there. */
  readonly ledger: ClaudeCodeLedger;
  /** Each session whose cleanup is not complete, by its close, and each close call while it runs (`admitClaudeCodeClose`). */
  readonly sessions: Set<() => Promise<unknown>>;
  /** The instance's own reads (status, quota, native queries), ended by the instance's abort. */
  readonly reads: () => Promise<unknown>;
  readonly deadlineMs: number;
  /** A process survived every stop of this attempt. */
  readonly unconfirmed: () => void;
  /** The seal, with nothing owed: called in the step that finds nothing pending, which ends admission. */
  readonly sealed?: () => void;
  /** Runs after the attempt is published: the instance's abort, whose listeners may dispose again. */
  readonly begin?: () => void;
}

const owing = (value: unknown) => (value as Partial<ClaudeCodeCleanup> | undefined)?.cleanup === 'owed';

/** The joins `admitClaudeCodeClose` adds: each replays one close attempt, so it is joined once and never closed again. */
const joins = new WeakSet<() => Promise<unknown>>();

/** A close call joins the instance's set while it runs, so dispose waits for it even after the session's own close finished. */
export function admitClaudeCodeClose(sessions: Set<() => Promise<unknown>>, closing: Promise<unknown>): void {
  const join = () => closing;
  joins.add(join);
  sessions.add(join);
  void closing.then(() => undefined, () => undefined).then(() => { sessions.delete(join); });
}

/** The instance's dispose: a call while an attempt runs joins it; one after an owed attempt starts the next; none follows a completed one. */
export function createClaudeCodeDisposer(input: ClaudeCodeDisposalInput): () => Promise<ClaudeCodeCleanup> {
  const owner = createClaudeCodeCleanupOwner({
    deadlineMs: () => input.deadlineMs,
    run: () => disposeClaudeCodeInstance(input),
    begin: () => input.begin?.(),
  });
  return () => owner.call();
}

/** One disposal attempt, to its seal or for as long as its work runs. */
export async function disposeClaudeCodeInstance(input: ClaudeCodeDisposalInput): Promise<ClaudeCodeCleanup> {
  const { ledger, sessions } = input;
  ledger.takeOwed();
  // A session close that returns owed gets one more pass once the registry confirmed every process ended (its failed stop may have
  // been finished there), and is judged by that pass; one still owed is closed again by the next disposal. A join replays an attempt:
  // waited for, never judged.
  const owedCloses: (() => Promise<unknown>)[] = [];
  const passed = new Set<() => Promise<unknown>>();
  const reclose: (() => Promise<unknown>)[] = [];
  const closeEach = () => {
    for (const close of [...sessions]) {
      sessions.delete(close);
      const called = new Promise<unknown>((resolve) => { resolve(close()); });
      if (joins.has(close)) { void ledger.owe('join', called.then(() => undefined, () => undefined)); continue; }
      const owed = () => { if (passed.has(close)) reclose.push(close); else owedCloses.push(close); };
      void ledger.owe('session', called.catch(() => ({ cleanup: 'owed' }))).then((outcome) => { if (owing(outcome)) owed(); });
    }
  };
  void ledger.owe('read', new Promise<unknown>((resolve) => { resolve(input.reads()); })).catch(() => undefined);
  try {
    for (;;) {
      closeEach();
      // Every pending piece of work, re-read after every change: a close registered meanwhile is joined, and a session handed in is closed.
      const work = (async () => {
        for (let pending = ledger.pending(); pending.length > 0 || sessions.size > 0; pending = ledger.pending()) {
          closeEach();
          await Promise.race([...pending, ledger.changed()]);
        }
      })();
      // The registry stops again each process whose stop failed, for as long as any work is pending.
      await Promise.all([work, ledger.processes.settled({ during: work, unconfirmed: input.unconfirmed })]);
      if (ledger.pending().length === 0 && sessions.size === 0 && owedCloses.length > 0 && ledger.processes.size() === 0) {
        for (const close of owedCloses.splice(0)) { passed.add(close); sessions.add(close); }
        continue;
      }
      // The seal: nothing pending, the outcome decided and, with nothing owed, admission ended, in this one synchronous step.
      if (ledger.pending().length === 0 && sessions.size === 0) {
        reclose.push(...owedCloses.splice(0));
        const owed = ledger.takeOwed().some((name) => name !== 'session') || reclose.length > 0 || ledger.processes.size() > 0;
        if (!owed) input.sealed?.();
        return owed ? CLAUDE_CODE_CLEANUP_OWED : CLAUDE_CODE_CLEANUP_COMPLETED;
      }
    }
  } finally {
    for (const close of reclose) sessions.add(close);
  }
}
