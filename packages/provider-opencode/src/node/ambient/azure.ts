// ------------------------------------------------------------------------------------------------
//                azure.ts - The Azure CLI OpenCode's Azure plugin signs in through (item 6) - Dependencies: boundedFile
// ------------------------------------------------------------------------------------------------

import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';

import { openCodeBoundedBy } from '../boundedFile.js';
import type { OpenCodeAmbientCredentials, OpenCodeAmbientLaunch } from './types.js';

/** Whether `path` is an executable file; `undefined` when the file system does not answer before `signal` ends. */
const executableFile = (path: string, signal: AbortSignal | undefined): Promise<boolean | undefined> => openCodeBoundedBy((async () => {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
})(), signal, undefined);

/**
 * Whether OpenCode 2.2.5's Azure plugin finds the Azure CLI, an executable `az` on the launched server's `PATH` (relative
 * entries from its directory, `PATHEXT`'s names on Windows), as its `which("az")` does. With it the plugin offers
 * "Microsoft Entra ID (Azure CLI)", and a connection made so sends the token `az account get-access-token` prints, which
 * the CLI derives from its own store when it runs: no file the provider can read holds it, so it is untraced, and so is
 * a lookup the file system does not answer in time (`unread`), as the other reads are bounded.
 */
export async function openCodeAzureCli(launch: OpenCodeAmbientLaunch): Promise<Pick<OpenCodeAmbientCredentials, 'untraced' | 'unread'> & { readonly values: readonly [] }> {
  const names = process.platform === 'win32'
    ? (launch.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((extension) => `az${extension.toLowerCase()}`) : ['az'];
  for (const directory of (launch.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const found = await executableFile(join(resolve(launch.cwd, directory), name), launch.signal);
      if (found !== false) return { values: [], untraced: found ? 1 : 0, unread: found ? 0 : 1 };
    }
  }
  return { values: [], untraced: 0, unread: 0 };
}
