// ------------------------------------------------------------------------------------------------
//                hostFault.ts - The host beneath a replay, scripted for the absolute paths the provider reads (checklist 12)
// ------------------------------------------------------------------------------------------------
// Imported before support/replay.ts, so it sits below the replay's own view of the host. Every read of
// a cloud session's token files or the managed configuration folder that reaches this layer is
// answered here, never by the host: counted, absent, or (once armed) failing as a host can fail it.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const ROOTS = ['/home/claude/.claude/remote', '/Library/Application Support/ClaudeCode', '/etc/claude-code'];
const hosted = (value: unknown) => typeof value === 'string' && ROOTS.some((root) => value === root || value.startsWith(`${root}/`));

/** What reached the host: every read of those paths, and the faults it gave. */
export const host = { reads: 0, faults: 0 };
let armed: string | undefined;

/** The next read of `path` that reaches the host fails with EIO. */
export function armHostFault(path: string | undefined): void {
  armed = path;
}

function failure(path: string): Error {
  host.reads += 1;
  if (armed === path) {
    armed = undefined;
    host.faults += 1;
    return Object.assign(new Error(`EIO: i/o error, open '${path}'`), { code: 'EIO' });
  }
  return Object.assign(new Error(`ENOENT: no such file or directory, '${path}'`), { code: 'ENOENT' });
}

for (const name of ['access', 'lstat', 'open', 'opendir', 'readdir', 'readFile', 'realpath', 'stat'] as const) {
  const promised = fs.promises[name] as (...args: unknown[]) => Promise<unknown>;
  (fs.promises as unknown as Record<string, unknown>)[name] = (...args: unknown[]) =>
    (hosted(args[0]) ? Promise.reject(failure(args[0] as string)) : Reflect.apply(promised, fs.promises, args));
  const sync = (fs as unknown as Record<string, (...args: unknown[]) => unknown>)[`${name}Sync`]!;
  (fs as unknown as Record<string, unknown>)[`${name}Sync`] = (...args: unknown[]) => {
    if (hosted(args[0])) throw failure(args[0] as string);
    return Reflect.apply(sync, fs, args);
  };
}
syncBuiltinESMExports();
