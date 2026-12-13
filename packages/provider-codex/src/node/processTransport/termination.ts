// ------------------------------------------------------------------------------------------------
//                termination.ts - Ends Codex and every process in its group: end of input, SIGTERM, then SIGKILL - Dependencies: contracts
// ------------------------------------------------------------------------------------------------

import { setTimeout as delay } from 'node:timers/promises';

import type { CodexAppServerProcess } from './contracts.js';

// ------------------------------------------------------------------------------------------------
//                Termination
// ------------------------------------------------------------------------------------------------

const GROUP_POLL_MS = 20;

export interface CodexProcessTermination {
  /** One attempt at a time; a failed attempt can be retried. */
  readonly terminate: () => Promise<void>;
}

export function createCodexProcessTermination(input: Readonly<{
  child: CodexAppServerProcess;
  exited: () => boolean;
  exit: Promise<void>;
  graceMs: number;
  killWaitMs: number;
  /** The failure thrown for a Codex that outlived SIGKILL. */
  outlived: () => Error;
}>): CodexProcessTermination {
  const { child } = input;
  let attempt: Promise<void> | null = null;
  const stopped = () => input.exited() && !(child.groupAlive?.() ?? false);

  async function until(done: () => boolean, milliseconds: number): Promise<boolean> {
    const deadline = performance.now() + milliseconds;
    while (!done()) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      const wait = new AbortController();
      await Promise.race([
        ...(input.exited() ? [] : [input.exit]),
        delay(Math.min(remaining, GROUP_POLL_MS), undefined, { signal: wait.signal }).catch(() => undefined),
      ]);
      wait.abort();
    }
    return true;
  }

  /**
   * Codex shuts down at the end of its input and stops the tool process groups it created, so it gets the
   * grace period for that first; only what is still left in its own group is then signalled. After SIGKILL
   * only Codex's own exit is awaited: a killed member another parent never reaps stays a zombie. No deadline shortens
   * this: Codex's grace is what lets it stop the tool groups it started, so a session's close returns at its deadline
   * and leaves the rest of this to run on.
   */
  async function run(): Promise<void> {
    child.stdin.end();
    await until(input.exited, input.graceMs);
    if (stopped()) return;
    child.kill('SIGTERM');
    if (await until(stopped, input.graceMs)) return;
    child.kill('SIGKILL');
    if (await until(input.exited, input.killWaitMs)) return;
    throw input.outlived();
  }

  return Object.freeze<CodexProcessTermination>({
    terminate() {
      attempt ??= run().catch((error: unknown) => {
        attempt = null;
        throw error;
      });
      return attempt;
    },
  });
}
