// ------------------------------------------------------------------------------------------------
//                workingDirectory.ts - Each session's own directory, required (MS009-D4) - Node.js
// ------------------------------------------------------------------------------------------------

import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

export class OpenCodeLaunchError extends Error {
  constructor(readonly reasonCode: string) {
    super('OpenCode could not be launched for the session.');
    this.name = 'OpenCodeLaunchError';
  }
}

/** The session's working directory as OpenCode sees it: absolute, existing, canonical. There is no root. */
export async function resolveSessionWorkingDirectory(requested: string): Promise<string> {
  if (typeof requested !== 'string' || !isAbsolute(requested)) throw new OpenCodeLaunchError('opencode_working_directory_invalid');
  try {
    const canonical = await realpath(requested);
    if (!(await stat(canonical)).isDirectory()) throw new Error('not a directory');
    return canonical;
  } catch {
    throw new OpenCodeLaunchError('opencode_working_directory_unavailable');
  }
}
