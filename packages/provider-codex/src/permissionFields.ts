// ------------------------------------------------------------------------------------------------
//                permissionFields.ts - Codex native approval, sandbox, reviewer and permission profile vocabulary
// ------------------------------------------------------------------------------------------------

export const CODEX_APPROVAL_POLICY_CONFIGURATION_KEY = 'approval_policy';
export const CODEX_APPROVALS_REVIEWER_CONFIGURATION_KEY = 'approvals_reviewer';
export const CODEX_SANDBOX_MODE_CONFIGURATION_KEY = 'sandbox_mode';
/** Codex's named permission profiles, which the running Codex lists; Codex refuses one combined with a sandbox mode. */
export const CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY = 'permission_profile';

/**
 * Codex's own values. `untrusted` cannot be set directly and `granular` needs object-valued flags, so
 * neither is a member choice; a configuration that sets one stays in effect under Codex default.
 */
export const CODEX_NATIVE_PERMISSION_FIELDS = Object.freeze([
  {
    key: CODEX_APPROVAL_POLICY_CONFIGURATION_KEY,
    label: 'Approval policy',
    description: 'When Codex pauses to ask before it acts (Codex approval_policy).',
    options: [
      { optionId: 'never', label: 'Never', description: 'Codex never asks; actions that need approval fail instead.' },
      { optionId: 'on-request', label: 'On request', description: 'Codex asks before actions outside its sandbox.' },
    ],
  },
  {
    key: CODEX_APPROVALS_REVIEWER_CONFIGURATION_KEY,
    label: 'Approvals reviewer',
    description: 'Who reviews Codex approval prompts (Codex approvals_reviewer).',
    options: [
      { optionId: 'auto_review', label: 'Auto-review', description: 'A Codex reviewer subagent decides eligible prompts.' },
      { optionId: 'user', label: 'User', description: 'You answer each approval prompt.' },
    ],
  },
  {
    key: CODEX_SANDBOX_MODE_CONFIGURATION_KEY,
    label: 'Sandbox mode',
    description: 'What Codex commands may change and reach (Codex sandbox_mode).',
    options: [
      { optionId: 'danger-full-access', label: 'Full access', description: 'No Codex sandbox; commands run with full access.' },
      { optionId: 'read-only', label: 'Read only', description: 'Commands may read files but not change them.' },
      { optionId: 'workspace-write', label: 'Workspace write', description: 'Commands may change the workspace; network stays off by default.' },
    ],
  },
] as const);
