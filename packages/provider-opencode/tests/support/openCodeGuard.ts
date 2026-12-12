// ------------------------------------------------------------------------------------------------
//                openCodeGuard.ts - Only a test process under the home guard starts the installed OpenCode (item 12)
// ------------------------------------------------------------------------------------------------

import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Set by `isolatedHome.mjs` once this process's home, XDG directories and TMPDIR are throwaway ones. */
const GUARDED = Symbol.for('agen-ai.opencode.isolated-home');
let ownerHome = false;

const same = (path: string, file: string) => {
  try {
    return realpathSync(resolve(path)) === realpathSync(file);
  } catch {
    return false;
  }
};

/** A module the process loads before its files (`--require`, `--import`, a loader), as an option or in `NODE_OPTIONS`. */
const PRELOAD = /^(?:--require|-r|--import|--loader|--experimental-loader)(?:=(.*))?$/u;
const preloads = (args: readonly string[]) => args.flatMap((arg, index) => {
  const found = PRELOAD.exec(arg);
  return found ? [found[1] ?? args[index + 1] ?? ''] : [];
});

/**
 * The owner's-account live test (`test:live:owner`), and it alone, runs OpenCode in the owner's own home: `owner` is
 * its own module URL, and the opt-out holds only while it is the process's only file and `tsx` its only preload, so no
 * file run beside it in the same process (`--test-isolation=none`) and no module loaded before it is let through.
 */
export function allowOpenCodeInOwnerHome(owner: string): void {
  const files = process.argv.slice(1);
  const loaded = preloads([...process.execArgv, ...(process.env.NODE_OPTIONS ?? '').split(/\s+/u).filter(Boolean)]);
  ownerHome = files.length === 1 && same(files[0]!, fileURLToPath(owner)) && loaded.every((module) => module === 'tsx');
}

/**
 * Throws unless this process runs under the home guard (`--import ./tests/support/isolatedHome.mjs`, first) or is the
 * owner's-account live test: `what` would start the installed OpenCode, which outside the guard writes to the real home.
 */
export function assertOpenCodeGuarded(what: string): void {
  if (ownerHome || (globalThis as Record<symbol, unknown>)[GUARDED] === true) return;
  throw new Error(`${what} would start the installed OpenCode in this process's own home: run it under the home guard `
    + '(node --import ./tests/support/isolatedHome.mjs --import tsx ...)');
}
