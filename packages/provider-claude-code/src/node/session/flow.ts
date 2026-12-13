// ------------------------------------------------------------------------------------------------
//                flow.ts - Backpressure from the application's reader onto Claude Code's stream (checklist 4)
// ------------------------------------------------------------------------------------------------
// The pump pulls Claude Code's next frame only while the running turn's output queue, or between turns
// the idle buffer, has room (one frame, one slot, whatever its size); no writer ever rejects, drops or
// truncates accepted data. Pausing the pull leaves Claude Code's frames in the SDK's own stream. While
// the pump waits, a control that confirms from native frames answers its honest unsettled status as
// soon as its write has succeeded, and Claude's frames settle it later; interrupt and close never wait
// on the reader.

export const CLAUDE_CODE_FLOW_DEFAULTS = Object.freeze({ outputCapacity: 20_000, idleCapacity: 512 });

export interface ClaudeCodeFlowLimits {
  /** Outputs a turn holds unread before the provider stops reading Claude Code's stream. */
  readonly outputCapacity: number;
  /** Frames held between turns before the provider stops reading Claude Code's stream. */
  readonly idleCapacity: number;
}

export function createClaudeCodeFlow() {
  let paused = false;
  const changes = new Set<() => void>();
  const pauses = new Set<() => void>();
  const wake = (waiters: Set<() => void>) => {
    const pending = [...waiters];
    waiters.clear();
    for (const resolve of pending) resolve();
  };

  return Object.freeze({
    get paused(): boolean { return paused; },
    /** Capacity may have changed: output was read, a turn started or ended, or the session is closing. */
    changed(): void { wake(changes); },
    next(): Promise<void> { return new Promise<void>((resolve) => changes.add(resolve)); },
    pause(): void {
      if (paused) return;
      paused = true;
      wake(pauses);
    },
    resume(): void { paused = false; },
    /** `settled`, or `unsettled()` as soon as the pump is waiting for the reader (at once if it already is). */
    race<Result>(settled: Promise<Result>, unsettled: () => Result): Promise<Result> {
      if (paused) return Promise.resolve(unsettled());
      return new Promise<Result>((resolve, reject) => {
        const onPause = () => resolve(unsettled());
        pauses.add(onPause);
        settled.then((value) => { pauses.delete(onPause); resolve(value); }, (error: unknown) => { pauses.delete(onPause); reject(error); });
      });
    },
  });
}

export type ClaudeCodeFlow = ReturnType<typeof createClaudeCodeFlow>;
