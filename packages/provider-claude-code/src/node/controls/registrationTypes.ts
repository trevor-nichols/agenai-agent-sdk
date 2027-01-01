// ------------------------------------------------------------------------------------------------
//                registrationTypes.ts - Private application-owned inputs for one Claude Code opening
// ------------------------------------------------------------------------------------------------

import type { ClaudeCodeSettingSource } from '../../controlTypes.js';

/** Inline native settings. Executable hooks must be absolute commands in the host's approved closure. */
export interface ClaudeCodeApprovedSettings {
  readonly language?: string;
  readonly outputStyle?: 'default' | 'Explanatory' | 'Learning';
  readonly respectGitignore?: boolean;
  readonly disableAllHooks?: boolean;
  readonly hooks?: Readonly<Partial<Record<'SessionStart' | 'PreToolUse' | 'PostToolUse' | 'Stop' | 'UserPromptSubmit',
    readonly Readonly<{
      matcher?: string;
      hooks: readonly Readonly<{ type: 'command'; command: string; args: readonly string[] }>[];
    }>[]>>>;
}

/** Host-only values. Bind their revision through readAuthority and keep them out of portable selections. */
export interface ClaudeCodeApprovedSources {
  /** Exact raw SHA-256 of each approved native settings file, by layer. */
  readonly settingFiles?: Readonly<Partial<Record<ClaudeCodeSettingSource, string>>>;
  readonly settings?: ClaudeCodeApprovedSettings;
  readonly mcpServers?: Readonly<Record<string, Readonly<{ type: 'stdio'; command: string; args: readonly string[] }>>>;
  readonly plugins?: readonly string[];
  readonly autoMemoryDirectory?: string;
  readonly plansDirectory?: string;
}
