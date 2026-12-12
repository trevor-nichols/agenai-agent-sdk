// ------------------------------------------------------------------------------------------------
//                nativeParameters.ts - Where each Codex setting travels and what thread/start reports - Dependencies: effectiveSettings
// ------------------------------------------------------------------------------------------------

import { codexApprovalPolicyValue, codexOptionId, type CodexConfigurationKey } from '../effectiveSettings.js';
import { CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY, CODEX_SANDBOX_MODE_CONFIGURATION_KEY } from '../permissionProfile.js';
import { codexRecord, codexString, type CodexJsonValue } from '../protocol.js';

// ------------------------------------------------------------------------------------------------
//                Native Parameters
// ------------------------------------------------------------------------------------------------

export type CodexParameterNames = Readonly<Partial<Record<CodexConfigurationKey, string>>>;

/**
 * `turn/start` takes sandbox policy objects whose defaults would replace the member's native
 * `[sandbox_workspace_write]` settings, so the sandbox mode travels on thread start, resume and fork.
 */
export const CODEX_THREAD_PARAMS: CodexParameterNames = Object.freeze({
  approval_policy: 'approvalPolicy',
  approvals_reviewer: 'approvalsReviewer',
  permission_profile: 'permissions',
  sandbox_mode: 'sandbox',
});
export const CODEX_TURN_PARAMS: CodexParameterNames = Object.freeze({
  approval_policy: 'approvalPolicy',
  approvals_reviewer: 'approvalsReviewer',
  model: 'model',
  permission_profile: 'permissions',
  reasoning_effort: 'effort',
});

const SANDBOX_MODES: Readonly<Record<string, string>> = Object.freeze({
  readOnly: 'read-only',
  workspaceWrite: 'workspace-write',
  dangerFullAccess: 'danger-full-access',
});

/** The values `thread/start` reports Codex resolved for the thread it created, read as the catalog reads them. */
export function codexResolvedThreadValues(result: CodexJsonValue): Partial<Record<CodexConfigurationKey, CodexJsonValue>> {
  const record = codexRecord(result);
  return {
    approval_policy: codexApprovalPolicyValue(record.approvalPolicy),
    approvals_reviewer: codexOptionId(record.approvalsReviewer),
    permission_profile: codexOptionId(codexRecord(record.activePermissionProfile).id),
    sandbox_mode: SANDBOX_MODES[codexString(codexRecord(record.sandbox).type) ?? ''],
    model: codexOptionId(record.model),
    reasoning_effort: codexOptionId(record.reasoningEffort),
  };
}

/** The opening's fields that hold each setting, and whether Codex reported it at all. */
const REPORTED: Readonly<Partial<Record<CodexConfigurationKey, (record: Readonly<Record<string, unknown>>) => unknown>>> = Object.freeze({
  approval_policy: (record) => record.approvalPolicy,
  approvals_reviewer: (record) => record.approvalsReviewer,
  permission_profile: (record) => record.activePermissionProfile,
  sandbox_mode: (record) => record.sandbox,
  model: (record) => record.model,
  reasoning_effort: (record) => record.reasoningEffort,
});

/** Settings an opening reported in a form the provider cannot read: the thread keeps them, and nothing replaces them. */
export function codexUnreadableThreadValues(result: CodexJsonValue): ReadonlySet<CodexConfigurationKey> {
  const record = codexRecord(result);
  const values = codexResolvedThreadValues(result);
  return new Set(Object.entries(REPORTED).flatMap(([key, field]) => {
    const reported = field(record);
    return reported !== undefined && reported !== null && values[key as CodexConfigurationKey] === undefined ? [key as CodexConfigurationKey] : [];
  }));
}

// ------------------------------------------------------------------------------------------------
//                Permission Pair
// ------------------------------------------------------------------------------------------------

/**
 * A permission profile and a sandbox mode each replace the other on the thread, and Codex refuses a
 * request carrying both, so each names the other.
 */
export function codexPairedPermissionKey(key: CodexConfigurationKey): CodexConfigurationKey | undefined {
  if (key === CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY) return CODEX_SANDBOX_MODE_CONFIGURATION_KEY;
  if (key === CODEX_SANDBOX_MODE_CONFIGURATION_KEY) return CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY;
  return undefined;
}
