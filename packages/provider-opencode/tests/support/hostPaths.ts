// ------------------------------------------------------------------------------------------------
//                hostPaths.ts - The host paths a test reads, each answered from the home guard's throwaway root (item 12) - Dependencies: isolatedHome.mjs
// ------------------------------------------------------------------------------------------------

import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** The guard's root for host paths (`isolatedHome.mjs`), and how often each host path was asked for. */
export interface OpenCodeHostPaths {
  readonly root: string;
  readonly reads: ReadonlyMap<string, number>;
}

export function openCodeHostPaths(): OpenCodeHostPaths {
  const found = (globalThis as Record<symbol, unknown>)[Symbol.for('agen-ai.opencode.host-paths')] as OpenCodeHostPaths | undefined;
  if (!found) throw new Error('The home guard (tests/support/isolatedHome.mjs) is not loaded, so host paths are not the fixture\'s.');
  return found;
}

/** Each fixture host file (an absolute path and its text) where a read of that path is answered; returns their removal. */
export function openCodeHostFiles(files: Readonly<Record<string, string>>): () => void {
  if (Object.keys(files).length === 0) return () => undefined;
  const { root } = openCodeHostPaths();
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return () => {
    for (const path of Object.keys(files)) rmSync(join(root, path), { force: true });
  };
}
