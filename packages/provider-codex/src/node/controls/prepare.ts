// ------------------------------------------------------------------------------------------------
//                prepare.ts - Validate a complete native Codex selection and project its approved selectors
// ------------------------------------------------------------------------------------------------

import { compareStringsByUnicodeCodePoint, parseAgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';
import { buildControlConfiguration, type ControlSource } from '@agen-ai/provider-kit/node';

import { codexControlSchema } from '../../controlReceipt.js';
import { codexControlFields, type CodexControlField, type CodexControlMenu, type CodexControlSelection } from '../../controlTypes.js';
import {
  CODEX_APPROVAL_POLICY_CONFIGURATION_KEY, CODEX_APPROVALS_REVIEWER_CONFIGURATION_KEY,
  CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY, CODEX_SANDBOX_MODE_CONFIGURATION_KEY,
} from '../../permissionFields.js';
import { CODEX_MODEL_CONFIGURATION_KEY, CODEX_REASONING_EFFORT_CONFIGURATION_KEY } from '../configurationOptions.js';
import { CODEX_INTERACTION_CATALOG_REVISION } from '../interactionCatalog.js';
import { validateCodexPreferences } from './preferences.js';

type SelectionKey = keyof CodexControlSelection;
function selectionKey(key: string): key is SelectionKey {
  return Object.hasOwn(codexControlFields, key);
}

function validateChoice(menu: CodexControlMenu, selection: CodexControlSelection) {
  if (menu.version !== 1) throw new ControlError('unsupported', 'prepare');
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw new ControlError('invalid', 'prepare');
  for (const key of Object.keys(selection)) {
    if (!selectionKey(key)) throw new ControlError('invalid', 'prepare');
    if (!codexControlSchema.fields[key].accepts(selection[key])) throw new ControlError('invalid', 'prepare', key);
  }
  for (const key of Object.keys(codexControlFields)) {
    if (!selectionKey(key) || Object.hasOwn(selection, key)) continue;
    if (key === 'model' || key === 'reasoningEffort') throw new ControlError('invalid', 'prepare', key);
    if (!menu.inherit.includes(key)) throw new ControlError('denied', 'prepare', key);
  }
  const { model, reasoningEffort, approvalPolicy, approvalsReviewer, access, serviceTier, collaboration } = selection;
  const rows = menu.models.filter(row => row.model === model);
  const row = rows[0];
  if (!row || rows.length !== 1) throw new ControlError(row ? 'ambiguous' : 'unsupported', 'prepare', 'model');
  if (!row.supportedReasoningEfforts.includes(reasoningEffort)) {
    throw new ControlError('unsupported', 'prepare', 'reasoningEffort');
  }
  if (approvalPolicy && !menu.approvalPolicies.includes(approvalPolicy)) {
    throw new ControlError('denied', 'prepare', 'approvalPolicy');
  }
  if (approvalsReviewer && (approvalPolicy !== 'on-request' || !menu.approvalsReviewers.includes(approvalsReviewer))) {
    throw new ControlError('denied', 'prepare', 'approvalsReviewer');
  }
  if (access && !(access.kind === 'sandbox' ? menu.sandboxModes.includes(access.mode) : menu.permissionProfiles.includes(access.id))) {
    throw new ControlError('denied', 'prepare', 'access');
  }
  if (access?.kind === 'profile') {
    const parent = menu.permissionProfileAliases?.find(alias => alias.id === access.id)?.extends;
    if (access.extends !== parent) throw new ControlError('denied', 'prepare', 'access');
  }
  if (serviceTier && !row.serviceTiers.includes(serviceTier.kind === 'standard' ? 'default' : serviceTier.id)) {
    throw new ControlError('unsupported', 'prepare', 'serviceTier');
  }
  if (collaboration) {
    const modes = menu.collaborationModes.filter(entry => entry.mode === collaboration);
    const preset = modes[0];
    if (modes.length > 1) throw new ControlError('ambiguous', 'prepare', 'collaboration');
    if (!preset || (preset.model !== undefined && preset.model !== model)
      || (preset.reasoningEffort !== undefined && preset.reasoningEffort !== reasoningEffort)) {
      throw new ControlError('unsupported', 'prepare', 'collaboration');
    }
  }
  validateCodexPreferences(menu, selection);
}

// The host populates all defaults. Project only approved values, leaving omitted native selectors absent.
function approvedCatalog(selection: CodexControlSelection) {
  const { model, reasoningEffort, approvalPolicy, approvalsReviewer, access } = selection;
  const choices: Record<string, string> = {
    [CODEX_MODEL_CONFIGURATION_KEY]: model, [CODEX_REASONING_EFFORT_CONFIGURATION_KEY]: reasoningEffort,
  };
  if (approvalPolicy) choices[CODEX_APPROVAL_POLICY_CONFIGURATION_KEY] = approvalPolicy;
  if (approvalsReviewer) choices[CODEX_APPROVALS_REVIEWER_CONFIGURATION_KEY] = approvalsReviewer;
  if (access?.kind === 'sandbox') choices[CODEX_SANDBOX_MODE_CONFIGURATION_KEY] = access.mode;
  if (access?.kind === 'profile') choices[CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY] = access.id;
  const fields = Object.keys(choices).sort(compareStringsByUnicodeCodePoint).map(key => ({
    key, revision: 1, label: key, scope: 'session', applicationTiming: 'immediate', mutable: true,
    fieldKind: 'single_select', currentValue: choices[key], options: [{ optionId: choices[key], label: choices[key] }],
  }));
  const catalog = parseAgentConfigurationCatalog({ revision: CODEX_INTERACTION_CATALOG_REVISION, fields });
  return { catalog, sessionConfiguration: buildControlConfiguration(catalog, choices) };
}

export const prepareCodexControls: ControlSource<CodexControlMenu, CodexControlSelection, CodexControlField>['prepare'] =
  ({ menu, selection, requireBeforeInput }) => {
    validateChoice(menu, selection);
    for (const field of requireBeforeInput) {
      if (!selectionKey(field) || codexControlFields[field].earliest !== 'before_input'
        || ((field === 'shellTool' || field === 'viewImage' || field === 'imageGeneration') && selection[field] === undefined)) {
        throw new ControlError('unsupported', 'prepare', field);
      }
    }
    return { ...approvedCatalog(selection), interactionMode: selection.collaboration ?? 'default', fields: selection };
  };
