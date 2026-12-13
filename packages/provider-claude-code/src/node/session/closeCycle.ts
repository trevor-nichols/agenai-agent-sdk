// ------------------------------------------------------------------------------------------------
//                closeCycle.ts - A session's close, one attempt at a time, each call returning by its own deadline (checklist 7)
// ------------------------------------------------------------------------------------------------
// Built on the one cleanup owner (cleanup.ts), which publishes a close's attempt before anything that can close the session again
// runs (its status change, an abort listener), so a reentrant call joins it whatever its input. The attempt runs close's steps (the interrupt, the turn's teardown, the restores,
// the answers owed), bounded by the deadline, then hands Claude Code's query back, which ends it with its normal shutdown grace; what
// goes on past the deadline stays owned and observed. Each call races the attempt against its own deadline as its outermost step,
// with nothing awaited outside it. Cleanup is completed only when the steps finished, the hand-back confirmed every group ended and
// the session owes nothing else; a call after an owed or failed attempt starts the next, and none follows a completed one while the
// session still owes nothing.

import {
  CLAUDE_CODE_CLEANUP_COMPLETED, CLAUDE_CODE_CLEANUP_OWED, createClaudeCodeCleanupOwner, type ClaudeCodeCleanupCaller,
} from './cleanup.js';
import type { ClaudeCodeCleanup } from './core.js';

export interface ClaudeCodeCloseCycleInput {
  /** Runs `operation` as the session runs its own (under its display policy). */
  readonly run: <T>(operation: () => T) => T;
  /** `operation`, or nothing once the attempt's deadline passes. */
  readonly within: <T>(operation: Promise<T>) => Promise<T | undefined>;
  /** Starts an attempt's deadline: the first attempt's is close's, a later one's (`fresh`) its own. */
  readonly deadline: (fresh: boolean) => void;
  /** How long each close call may take before it returns. */
  readonly deadlineMs: () => number;
  /** Close began: the session takes no more work. Idempotent; it may close the session again, which joins the attempt. */
  readonly began: () => void;
  /** Close's steps before its own hand-back, which they may make themselves (`opening`: the session was never handed out). */
  readonly steps: (opening: boolean) => Promise<void>;
  /** Ends Claude Code with its normal shutdown grace: whether every group was confirmed ended. */
  readonly end: () => Promise<boolean>;
  /** Whether the session still owes cleanup the hand-back did not cover (a process started after it, not yet confirmed ended). */
  readonly owed: () => boolean;
  readonly unconfirmed: () => void;
  readonly incomplete: () => void;
  /** An attempt's steps and hand-back finished. */
  readonly finished: () => void;
  /** Each close call while it runs, which the instance's dispose joins (one after close finished, re-stopping Claude Code, included). */
  readonly admit?: (close: Promise<unknown>) => void;
}

export type ClaudeCodeCloseCycle = ReturnType<typeof createClaudeCodeCloseCycle>;

export function createClaudeCodeCloseCycle(input: ClaudeCodeCloseCycleInput) {
  let fresh = false;
  let released = false;
  let retired: Promise<boolean> | undefined;
  let signalExited!: () => void;
  const exited = new Promise<void>((resolve) => { signalExited = resolve; });

  /** Hands Claude Code's query back, once per attempt: no write reaches Claude after it. */
  function handBack(): Promise<boolean> {
    released = true;
    retired ??= input.end().then((ended) => ended, () => false).then((ended) => {
      if (!ended) input.unconfirmed();
      return ended;
    }).finally(signalExited);
    return retired;
  }

  async function attempt(opening: boolean): Promise<ClaudeCodeCleanup> {
    retired = undefined;
    // A later attempt only hands Claude Code back again: its steps already ran. The hand-back starts once the steps finish or the
    // deadline passes, whichever comes first, and close's own end (the session no longer takes an answer as its own) is then too.
    const steps = fresh ? Promise.resolve(true) : input.steps(opening).then(() => true, () => { input.incomplete(); return false; });
    await input.within(steps);
    const handedBack = handBack();
    await input.within(handedBack);
    input.finished();
    const ended = await handedBack;
    return (await steps) && ended && !input.owed() ? CLAUDE_CODE_CLEANUP_COMPLETED : CLAUDE_CODE_CLEANUP_OWED;
  }

  const owner = createClaudeCodeCleanupOwner<boolean>({
    deadlineMs: input.deadlineMs,
    armed: (again) => { fresh = again; input.deadline(again); },
    run: (opening) => input.run(() => attempt(opening)),
    failed: () => input.incomplete(),
    begin: input.began,
    owes: input.owed,
    ...(input.admit ? { admit: input.admit } : {}),
  });

  return Object.freeze({
    /** Hands Claude Code's query back, once per attempt: no write reaches Claude after it. */
    handBack,
    /** Whether close has handed Claude Code's query back. */
    get released() { return released; },
    /** Settles once the first hand-back's end of Claude Code settles, whether or not every group was confirmed ended. */
    exited,
    /** A call while an attempt runs joins it; one after an owed or failed attempt starts the next; none follows a completed one. */
    close(opening = false, caller?: ClaudeCodeCleanupCaller): Promise<ClaudeCodeCleanup> {
      return owner.call(opening, caller);
    },
    /** The same attempt, to its end however long it runs: what the instance's dispose joins, under its own deadline. */
    cleanup(opening = false): Promise<ClaudeCodeCleanup> {
      return owner.attempt(opening);
    },
  });
}
