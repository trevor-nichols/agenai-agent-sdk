// ------------------------------------------------------------------------------------------------
//                helpers.ts - Codex app-server launch arguments, timeouts and binary path - Dependencies: runtimePolicy
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';
import type { CodexAuthMode } from '../homeLayout.js';
import { createCodexRuntimePolicyOverrides } from '../runtimePolicy.js';
import { CodexAppServerProcessTransportError } from './contracts.js';

// ------------------------------------------------------------------------------------------------
//                Helpers
// ------------------------------------------------------------------------------------------------

export const DEFAULT_TERMINATION_GRACE_PERIOD_MS = 5_000;
export const DEFAULT_TERMINATION_KILL_WAIT_MS = 2_000;

export function codexAppServerArgs(input: {
  readonly authMode: CodexAuthMode;
  readonly verifiedApiKey?: boolean;
  readonly env?: NodeJS.ProcessEnv;
}): readonly string[] {
  const configOverrides = createCodexRuntimePolicyOverrides({
    authMode: input.authMode,
    verifiedApiKey: input.verifiedApiKey,
    env: input.env,
  });
  return [
    ...configOverrides.flatMap((override) => ['-c', override]),
    'app-server',
    '--listen', 'stdio://',
  ];
}

export function resolvePositiveTimeoutMs(
  value: number | undefined,
  fallback: number,
  optionName: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new CodexAppServerProcessTransportError(
      'codex_app_server_shutdown_timeout_invalid',
      `${optionName} must be a positive safe integer.`,
      { optionName, value: resolved },
    );
  }

  return resolved;
}

export function validateCodexAppServerBinaryPath(value: string): string {
  const binaryPath = value.trim();
  if (!binaryPath || !isAbsolute(binaryPath)) {
    throw new CodexAppServerProcessTransportError(
      binaryPath ? 'codex_binary_path_not_absolute' : 'codex_binary_missing',
      binaryPath
        ? 'Codex binary path must be absolute.'
        : 'Codex binary path is required.',
      binaryPath ? { binaryPathPresent: true } : {},
    );
  }
  return binaryPath;
}
