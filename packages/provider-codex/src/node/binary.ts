// ------------------------------------------------------------------------------------------------
//                binary.ts - Installed Codex executable discovery
// ------------------------------------------------------------------------------------------------

import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, resolve } from 'node:path';

import { codexFailureWithoutExit, createCodexProcessFailureReporter, type CodexProcessFailureObserver } from './diagnostics.js';
import { CodexAppServerProcessTransportError } from './processTransport/contracts.js';
import { validateCodexAppServerBinaryPath } from './processTransport/helpers.js';

// ------------------------------------------------------------------------------------------------
//                Discovery
// ------------------------------------------------------------------------------------------------

const CODEX_EXECUTABLE_NAME = 'codex';

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A configured path wins; otherwise the first executable `codex` on the child's PATH, searched as execvp
 * searches it from the child's working directory: an empty entry is that directory and a relative one starts there.
 */
export function resolveCodexBinaryPath(input: {
  readonly binaryPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly workingDirectory: string;
}): string | undefined {
  const configured = input.binaryPath?.trim();
  if (configured) return configured;
  const path = input.env?.PATH;
  if (path === undefined) return undefined;
  for (const directory of path.split(delimiter)) {
    const candidate = resolve(input.workingDirectory, directory, CODEX_EXECUTABLE_NAME);
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

/** The Codex a launch runs; a Codex that cannot be found reaches `onFailure` once before the failure is thrown. */
export function discoverCodexBinary(input: Parameters<typeof resolveCodexBinaryPath>[0] & Readonly<{
  onFailure?: CodexProcessFailureObserver;
}>): string {
  try {
    const found = resolveCodexBinaryPath(input);
    if (found === undefined) {
      throw new CodexAppServerProcessTransportError(
        'codex_binary_missing',
        'Codex was not found; configure binaryPath or install codex on the PATH.',
      );
    }
    return validateCodexAppServerBinaryPath(found);
  } catch (error) {
    if (error instanceof CodexAppServerProcessTransportError) {
      createCodexProcessFailureReporter(input.onFailure).end(codexFailureWithoutExit(error.reasonCode));
    }
    throw error;
  }
}
