// ------------------------------------------------------------------------------------------------
//                cleanup.ts - What close and disposal still owe, each call bounded by its own deadline
// ------------------------------------------------------------------------------------------------
// Close and disposal resolve with what is still owed, the interim shape Claude Code's provider uses
// until MS012 moves every provider onto the runtime's `agentCleanupOwed`. Each call arms its own
// deadline before anything else runs, and the race against it is the outermost step; the attempt
// goes on owned and observed past it, and a step that fails leaves its work owed.

export type CursorCleanup = Readonly<{ cleanup: 'completed' | 'owed' }>;

export const cursorCleanupCompleted: CursorCleanup = Object.freeze({ cleanup: 'completed' });
export const cursorCleanupOwed: CursorCleanup = Object.freeze({ cleanup: 'owed' });

// Long enough for Cursor's own dispose (its privacy, `git` and `gh`, and analytics steps are bounded
// at 3, 10 and 2 seconds), configurable through `limits`.
export const cursorCleanupDefaultMs = 30_000;

// The runtime types close and dispose `MaybePromise<void>`: a caller of that interface awaits and
// ignores the value, and one that knows this provider reads it.
export const cursorCleanupResult = (cleanup: Promise<CursorCleanup>) => cleanup as Promise<unknown> as Promise<void>;

export function withinCursorDeadline(deadlineMs: number, attempt: () => Promise<CursorCleanup>, onTimeout?: () => void): Promise<CursorCleanup> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { onTimeout?.(); resolve(cursorCleanupOwed); }, deadlineMs);
    const settle = (outcome: CursorCleanup) => { clearTimeout(timer); resolve(outcome); };
    try {
      attempt().then(settle, () => settle(cursorCleanupOwed));
    } catch {
      settle(cursorCleanupOwed);
    }
  });
}

// A deadline limit is a whole number of milliseconds up to Node's largest delay.
export function cursorCleanupLimit(value: number | undefined) {
  if (value === undefined) return cursorCleanupDefaultMs;
  if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647) {
    throw new RangeError('Cursor close and dispose deadlines are whole milliseconds from 0 to 2,147,483,647.');
  }
  return value;
}
