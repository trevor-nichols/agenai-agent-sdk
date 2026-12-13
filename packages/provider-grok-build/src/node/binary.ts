// ------------------------------------------------------------------------------------------------
//                binary.ts - Installed Grok Build executable discovery
// ------------------------------------------------------------------------------------------------

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

const GROK_EXECUTABLE_NAME = 'grok';

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A configured absolute path wins; otherwise the first executable `grok` on the the provider PATH. */
export function resolveGrokBuildBinaryPath(input: {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string | undefined {
  const configured = input.binaryPath;
  if (configured !== undefined) return isExecutableFile(configured) ? configured : undefined;
  for (const directory of (input.env?.PATH ?? '').split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue;
    const candidate = join(directory, GROK_EXECUTABLE_NAME);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}
