// ------------------------------------------------------------------------------------------------
//                binary.ts - Generalizes providerAdapters/{codex,grokBuild,opencode}/binary.ts
// ------------------------------------------------------------------------------------------------

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, resolve } from 'node:path';

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveHarnessBinary(input: {
  readonly command: string;
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): string | null {
  const configured = input.binaryPath;
  if (configured !== undefined && isAbsolute(configured) && isExecutableFile(configured)) return configured;
  if (!input.command || input.command.includes('/') || input.command.includes('\0')) return null;
  const path = (input.env ?? process.env).PATH;
  if (path === undefined) return null;
  for (const directory of path.split(delimiter)) {
    const candidate = resolve(directory, input.command);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}
