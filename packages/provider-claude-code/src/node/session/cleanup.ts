// ------------------------------------------------------------------------------------------------
//                cleanup.ts - The one cleanup owner every close and disposal is built on (checklist 7)
// ------------------------------------------------------------------------------------------------
// Each call enters in one order: it joins an attempt under way before anything checks its input; otherwise its input is
// checked, its deadline is armed, the attempt's own deadline is set and the attempt is published, and only then do the
// stop's listeners run, so a call one of them makes (whatever its input) joins the attempt and the time they take counts
// against the deadline. The race against the deadline is the call's outermost step, nothing is awaited outside it, and the
// attempt goes on owned and observed past it. A failed attempt is owed; the owner keeps what the next call needs (whether
// the last attempt completed, and whether cleanup is owed again since), and nothing else arms a cleanup deadline or runs a
// stop listener (tests/cleanupOwnerCensus.test.ts).

import { waitForClaudeCodeCaller, type ClaudeCodeWriteOwner } from './callerWait.js';
import type { ClaudeCodeCleanup } from './core.js';

export const CLAUDE_CODE_CLEANUP_COMPLETED: ClaudeCodeCleanup = Object.freeze({ cleanup: 'completed' });
export const CLAUDE_CODE_CLEANUP_OWED: ClaudeCodeCleanup = Object.freeze({ cleanup: 'owed' });

/** A call's wait for its attempt: the attempt's outcome, or `owed` at the deadline armed as the call entered. */
type ClaudeCodeCleanupWait = (attempt: Promise<ClaudeCodeCleanup>) => Promise<ClaudeCodeCleanup>;

/** The deadline armed now, so everything after it (the stop's listeners included) counts against it. */
function armClaudeCodeCleanupDeadline(deadlineMs: number): ClaudeCodeCleanupWait {
  let expire!: () => void;
  const expired = new Promise<void>((resolve) => { expire = resolve; });
  const timer = setTimeout(expire, Math.max(0, deadlineMs));
  return (attempt) => new Promise((resolve) => {
    void expired.then(() => resolve(CLAUDE_CODE_CLEANUP_OWED));
    // An attempt that settles after the deadline is still observed.
    attempt.then((outcome) => { clearTimeout(timer); resolve(outcome); }, () => { clearTimeout(timer); resolve(CLAUDE_CODE_CLEANUP_OWED); });
  });
}

export interface ClaudeCodeCleanupCaller {
  readonly signal: AbortSignal | undefined;
  readonly leave: ReturnType<ClaudeCodeWriteOwner['enter']> | undefined;
}

export interface ClaudeCodeCleanupOwnerInput<Input> {
  /** A new call's own input, checked only with no attempt under way (a call that joins one is never refused); throws its refusal. */
  readonly validate?: (input: Input) => void;
  /** How long each call may take before it returns. */
  readonly deadlineMs: () => number;
  /** Sets the attempt's own deadline before it is published: `fresh` once an earlier attempt ran. */
  readonly armed?: (fresh: boolean) => void;
  /** One attempt. One that fails is owed, and `failed` hears of it. */
  readonly run: (input: Input) => Promise<ClaudeCodeCleanup>;
  readonly failed?: (error: unknown) => void;
  /** The stop's listeners, run after the attempt is published, once per attempt. */
  readonly begin: () => void;
  /** Whether cleanup is owed again after a completed attempt (a process started since it, not confirmed ended). */
  readonly owes?: () => boolean;
  /** Each call's attempt, the one it started or joined (the instance's dispose joins a session's close). */
  readonly admit?: (attempt: Promise<ClaudeCodeCleanup>) => void;
}

/** A call while an attempt runs joins it; one after an owed or failed attempt starts the next; none follows a completed one. */
export function createClaudeCodeCleanupOwner<Input = void>(input: ClaudeCodeCleanupOwnerInput<Input>) {
  let current: Promise<ClaudeCodeCleanup> | undefined;
  let attempts = 0;
  let complete = false;

  /** The call's attempt (undefined once cleanup completed and nothing is owed since), with `wait` armed first when bounded. */
  function enter(call: Input, bounded: boolean, signal?: AbortSignal): readonly [Promise<ClaudeCodeCleanup> | undefined, ClaudeCodeCleanupWait | undefined] {
    if (!current) {
      signal?.throwIfAborted();
      input.validate?.(call);
    }
    const starts = !current && !(complete && !(input.owes?.() ?? false));
    const wait = bounded && (starts || current) ? armClaudeCodeCleanupDeadline(input.deadlineMs()) : undefined;
    if (starts) {
      input.armed?.(attempts > 0);
      attempts += 1;
      const attempt: Promise<ClaudeCodeCleanup> = Promise.resolve().then(() => input.run(call)).then((outcome) => {
        complete = outcome.cleanup === 'completed';
        return outcome;
      }, (error: unknown) => {
        complete = false;
        input.failed?.(error);
        return CLAUDE_CODE_CLEANUP_OWED;
      }).finally(() => { if (current === attempt) current = undefined; });
      current = attempt;
    }
    const running = current;
    if (starts) input.begin();
    if (running) input.admit?.(running);
    return [running, wait];
  }

  return Object.freeze({
    /** Returns by its own deadline: the attempt's outcome, or `owed` while it goes on. */
    call(call: Input, caller?: ClaudeCodeCleanupCaller): Promise<ClaudeCodeCleanup> {
      try {
        const [running, wait] = enter(call, true, caller?.signal);
        const work = running && wait ? wait(running) : Promise.resolve(CLAUDE_CODE_CLEANUP_COMPLETED);
        return caller ? waitForClaudeCodeCaller(work, caller.signal, () => CLAUDE_CODE_CLEANUP_OWED, caller.leave,
          (outcome) => outcome.cleanup === 'owed' ? 'owed' : false) : work;
      } catch (error) {
        caller?.leave?.(false);
        return Promise.reject(error);
      }
    },
    /** The same attempt to its end, however long it runs: what a disposal joins under its own deadline. */
    attempt(call: Input): Promise<ClaudeCodeCleanup> {
      try {
        return enter(call, false)[0] ?? Promise.resolve(CLAUDE_CODE_CLEANUP_COMPLETED);
      } catch (error) {
        return Promise.reject(error);
      }
    },
    /** Whether the last attempt completed. */
    get complete() { return complete; },
  });
}
