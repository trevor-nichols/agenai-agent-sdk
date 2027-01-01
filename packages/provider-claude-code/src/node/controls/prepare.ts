// ------------------------------------------------------------------------------------------------
//                prepare.ts - Admit model-specific Claude choices and build the matching host selectors
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { compareStringsByUnicodeCodePoint, parseAgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';
import { buildControlConfiguration, type ControlSource } from '@agen-ai/provider-kit/node';

import { claudeCodeControlSchema } from '../../controlReceipt.js';
import {
  claudeCodeControlFields, claudeCodeSelectionConflict, type ClaudeCodeControlField, type ClaudeCodeControlMenu, type ClaudeCodeControlSelection,
} from '../../controlTypes.js';
import { CLAUDE_CODE_CONFIGURATION_FIELDS as keys } from '../../identity.js';
import { claudeCodeAppliedMode } from '../permissionModes.js';
import { emptyClaudeCodePolicy, sourcePolicyOf } from './sourcePolicy.js';

function selectable(name: string): name is keyof ClaudeCodeControlSelection {
  return Object.hasOwn(claudeCodeControlFields, name);
}

function validate(menu: ClaudeCodeControlMenu, selection: ClaudeCodeControlSelection) {
  if (menu.version !== 1) throw new ControlError('unsupported', 'prepare');
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw new ControlError('invalid', 'prepare');
  for (const key of Object.keys(selection)) {
    if (!selectable(key)) throw new ControlError('invalid', 'prepare');
    if (selection[key] === null || !claudeCodeControlSchema.fields[key].accepts(selection[key])) {
      throw new ControlError('invalid', 'prepare', key);
    }
  }
  for (const name of ['model', 'settingSources', 'strictMcpConfig', 'mcpServers'] as const) {
    if (!Object.hasOwn(selection, name)) throw new ControlError('incomplete', 'prepare', name);
  }
  if (!isDeepStrictEqual(menu.sourcePolicy ?? emptyClaudeCodePolicy, sourcePolicyOf(selection))) {
    throw new ControlError('stale', 'prepare', 'settingSources');
  }
  const conflict = claudeCodeSelectionConflict(selection);
  if (conflict) throw new ControlError('denied', 'prepare', conflict);
  if (selection.sandbox && !['darwin', 'linux'].includes(process.platform)) {
    throw new ControlError('unsupported', 'prepare', 'sandbox');
  }
  for (const flag of ['restricted', 'permissionPrompts'] as const) {
    if (selection[flag] !== undefined && !menu.launchOptions?.[flag]) throw new ControlError('unsupported', 'prepare', flag);
  }
  const { model, effort, fastMode, permissionMode, thinking, tools, allowedTools, disallowedTools } = selection;
  const row = menu.models.find(entry => entry.value === model);
  if (!row) throw new ControlError(menu.exclusions.find(entry => entry.field === 'model' && entry.model === model)?.reason
    ?? 'unsupported', 'prepare', 'model');
  if (effort && (row.supportsEffort === false || !row.supportedEffortLevels?.includes(effort))) {
    throw new ControlError('unsupported', 'prepare', 'effort');
  }
  if (fastMode !== undefined && row.supportsFastMode !== true) throw new ControlError('unsupported', 'prepare', 'fastMode');
  // An adaptive model can turn a fixed token budget into a different behavior.
  if ((thinking?.type === 'adaptive' && row.supportsAdaptiveThinking !== true)
    || (thinking?.type === 'enabled' && row.supportsAdaptiveThinking !== false)
    || (thinking?.type === 'disabled' && row.supportsThinkingOff !== true)) {
    throw new ControlError('unsupported', 'prepare', 'thinking');
  }
  const choice = menu.permissionModes.find(value => claudeCodeAppliedMode(value) === permissionMode);
  if (permissionMode && (!choice || (permissionMode === 'auto' && row.supportsAutoMode !== true)
    || (permissionMode === 'bypassPermissions' && process.getuid?.() === 0))) {
    throw new ControlError('unsupported', 'prepare', 'permissionMode');
  }
  if (permissionMode === 'plan' && ['EnterPlanMode', 'ExitPlanMode'].some(name =>
    disallowedTools?.includes(name) || (tools !== undefined && tools !== 'preset' && !tools.includes(name)))) {
    throw new ControlError('denied', 'prepare', 'tools');
  }
  if (allowedTools?.some(name => disallowedTools?.includes(name)
    || (tools !== undefined && tools !== 'preset' && !tools.includes(name)))) {
    throw new ControlError('denied', 'prepare', 'allowedTools');
  }
  return choice;
}

export const prepareClaudeCodeControls: ControlSource<
  ClaudeCodeControlMenu, ClaudeCodeControlSelection, ClaudeCodeControlField
>['prepare'] = ({ menu, sessionId, selection, requireBeforeInput, structuredOutput }) => {
  if (menu.reservationId !== undefined && sessionId === menu.reservationId) throw new ControlError('invalid', 'prepare');
  if (structuredOutput && (structuredOutput !== 'session' || !menu.launchOptions?.structuredOutput)) {
    throw new ControlError('unsupported', 'prepare');
  }
  const choice = validate(menu, selection);
  for (const field of requireBeforeInput) {
    if ((field === 'pluginsApplied' && !selection.plugins)
      || ((field === 'sandboxEnabled' || field === 'sandboxReady') && !selection.sandbox)
      || (field === 'autoCompactWindow' && selection.autoCompactWindow === undefined) || !Object.hasOwn(claudeCodeControlSchema.fields, field)
      || claudeCodeControlSchema.fields[field].earliest !== 'before_input') {
      throw new ControlError('unsupported', 'prepare', field);
    }
  }
  // A host fills every published selector. Never synthesize a default for an omitted setting.
  const choices: Record<string, string> = { [keys.model]: selection.model };
  if (selection.effort) choices[keys.effort] = selection.effort;
  if (choice) choices[keys.permissionMode] = choice;
  const fields = Object.keys(choices).sort(compareStringsByUnicodeCodePoint).map(key => ({
    key, label: key, scope: 'session', applicationTiming: 'immediate', revision: 1, mutable: true,
    fieldKind: 'single_select', currentValue: choices[key], options: [{ optionId: choices[key], label: choices[key] }],
  }));
  const catalog = parseAgentConfigurationCatalog({ revision: 1, fields });
  return { catalog, sessionConfiguration: buildControlConfiguration(catalog, choices),
    interactionMode: selection.permissionMode === 'plan' ? 'plan' : 'default', fields: selection };
};
