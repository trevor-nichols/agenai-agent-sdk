// ------------------------------------------------------------------------------------------------
//                permissionProfile.ts - Codex native approval, sandbox and reviewer settings
// ------------------------------------------------------------------------------------------------

import { realpath, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';

// ------------------------------------------------------------------------------------------------
//                Native Settings Vocabulary
// ------------------------------------------------------------------------------------------------

export {
  CODEX_APPROVAL_POLICY_CONFIGURATION_KEY,
  CODEX_APPROVALS_REVIEWER_CONFIGURATION_KEY,
  CODEX_NATIVE_PERMISSION_FIELDS,
  CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY,
  CODEX_SANDBOX_MODE_CONFIGURATION_KEY,
} from '../permissionFields.js';

// ------------------------------------------------------------------------------------------------
//                Working Directory
// ------------------------------------------------------------------------------------------------

export class CodexWorkingDirectoryError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
    readonly status: AgentProviderReadiness['status'] = 'unavailable',
    readonly diagnostics: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CodexWorkingDirectoryError';
  }
}

/** The directory Codex runs in: an absolute path to an existing directory, resolved with `realpath`. */
export async function resolveCodexWorkingDirectory(value: string | undefined): Promise<string> {
  const workingDirectory = value?.trim();
  if (!workingDirectory) {
    throw new CodexWorkingDirectoryError('codex_working_directory_missing', 'Codex needs a working directory.');
  }
  if (!isAbsolute(workingDirectory)) {
    throw new CodexWorkingDirectoryError('codex_working_directory_not_absolute', 'Codex working directory must be absolute.');
  }
  let canonical: string;
  try {
    canonical = await realpath(workingDirectory);
  } catch {
    throw new CodexWorkingDirectoryError('codex_working_directory_unreadable', 'Codex working directory could not be resolved.');
  }
  if (!(await stat(canonical)).isDirectory()) {
    throw new CodexWorkingDirectoryError('codex_working_directory_not_directory', 'Codex working directory must be a directory.');
  }
  return canonical;
}
