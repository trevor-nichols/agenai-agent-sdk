// ------------------------------------------------------------------------------------------------
//                homeGuardMarker.ts - Whether homeGuard.mjs runs in this process, for a file that requires it conditionally - Dependencies: homeGuard
// ------------------------------------------------------------------------------------------------

const MARKER = Symbol.for('agen-ai.provider-codex.homeGuard');

/** The throwaway home `homeGuard.mjs` set up in this process, or undefined when no runner loaded it. */
export const guardedHome = (): string | undefined => (globalThis as Record<symbol, unknown>)[MARKER] as string | undefined;

/** Refuses to go on unless the runner loaded `homeGuard.mjs`, so the process runs in a throwaway home. */
export function requireCodexHomeGuard(): void {
  if (guardedHome() === undefined) {
    throw new Error('Load tests/support/homeGuard.mjs with --import before tsx: every test process runs in a throwaway home.');
  }
}
