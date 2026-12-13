// ------------------------------------------------------------------------------------------------
//                binary.ts - Installed OpenCode executable discovery
// ------------------------------------------------------------------------------------------------

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

const OPENCODE_EXECUTABLE_NAME = 'opencode';

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** A configured absolute path wins when it is an executable file; otherwise the first `opencode` on the child's PATH. */
export function resolveOpenCodeBinaryPath(input: {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string | undefined {
  const configured = input.binaryPath?.trim();
  if (configured) return isExecutableFile(configured) ? configured : undefined;
  for (const directory of (input.env?.PATH ?? '').split(delimiter)) {
    if (!directory || !isAbsolute(directory)) continue;
    const candidate = join(directory, OPENCODE_EXECUTABLE_NAME);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}
