// ------------------------------------------------------------------------------------------------
//                heldPaths.ts - The provider's file reads under some paths held until the test lets them go
// ------------------------------------------------------------------------------------------------
// The provider runs in the test process, so its configuration reads (node:fs/promises) are this process's: every call on a path
// `held` names waits until `release()` (or the test's end), whoever makes it; every other call goes on. `reached()` tells when a
// held call is waiting. A slow plugin tree, say: the reader reads the global configuration before any plugin, so once a plugin
// call waits, the global file is in the record and the inventory is still outstanding.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import type { TestContext } from 'node:test';

const GATED = ['open', 'stat', 'lstat', 'readdir', 'realpath', 'statfs', 'readFile', 'opendir'] as const;

export function holdPaths(t: TestContext, held: (path: string) => boolean): Readonly<{ reached: () => boolean; release: () => void }> {
  const promises = fs.promises as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const originals = GATED.map((name) => [name, promises[name]!] as const);
  let reached = false;
  let open = () => undefined as void;
  const opened = new Promise<void>((resolveGate) => { open = resolveGate; });
  let released = false;
  for (const [name, original] of originals) {
    promises[name] = async function (this: unknown, ...args: unknown[]) {
      if (!released && typeof args[0] === 'string' && held(resolve(args[0]))) {
        reached = true;
        await opened;
      }
      return Reflect.apply(original, this, args);
    };
  }
  syncBuiltinESMExports();
  const release = () => { released = true; open(); };
  t.after(() => {
    release();
    for (const [name, original] of originals) promises[name] = original;
    syncBuiltinESMExports();
  });
  return { reached: () => reached, release };
}
