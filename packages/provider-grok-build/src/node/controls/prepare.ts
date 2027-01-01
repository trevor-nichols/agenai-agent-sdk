// ------------------------------------------------------------------------------------------------
//                prepare.ts - Project one verified Grok Build model and effort onto the host and ACP
// ------------------------------------------------------------------------------------------------

import { parseAgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';
import { buildControlConfiguration, type ControlSource } from '@agen-ai/provider-kit/node';

import { grokBuildControlSchema } from '../../controlReceipt.js';
import {
  grokBuildConflictingOption, grokBuildControlFields, grokBuildLaunchOptions, isGrokBuildControlModel,
  type GrokBuildControlField, type GrokBuildControlMenu,
  type GrokBuildControlModel, type GrokBuildControlSelection,
} from '../../controlTypes.js';
import {
  GROK_BUILD_MODEL_CONFIGURATION_KEY as modelKey,
  GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY as effortKey,
} from '../configurationCatalog.js';
import { GROK_BUILD_INTERACTION_CATALOG_REVISION } from '../interactionCatalog.js';

function selectable(key: string): key is keyof GrokBuildControlSelection {
  return Object.hasOwn(grokBuildControlFields, key);
}

function unavailable(menu: GrokBuildControlMenu, field: 'model' | 'effort', choice: GrokBuildControlSelection): never {
  const exclusion = menu.exclusions.find(item => item.field === field && item.model === choice.model
    && (field !== 'effort' || item.effort === choice.effort));
  throw new ControlError(exclusion?.reason ?? 'unsupported', 'prepare', field);
}

function pair(row: GrokBuildControlModel, choice: GrokBuildControlSelection, menu: GrokBuildControlMenu) {
  const inherited = choice.effort === undefined;
  if (inherited && !row.inherited) unavailable(menu, 'effort', choice);
  const id = choice.effort ?? row.inherited?.effort;
  const matches = row.efforts.filter(option => option.id === id);
  if (matches.length > 1) throw new ControlError('ambiguous', 'prepare', 'effort');
  const effort = matches[0];
  if (id !== undefined && !effort) unavailable(menu, 'effort', choice);
  if (effort && (!grokBuildControlSchema.fields.effort.accepts(effort.id)
    || !grokBuildControlSchema.fields.effortValue.accepts(effort.value)
    || row.efforts.some(other => other !== effort && other.value === effort.value))) {
    throw new ControlError('ambiguous', 'prepare', 'effort');
  }
  const samplingModel = inherited ? row.inherited?.samplingModel : effort?.samplingModel;
  if (!grokBuildControlSchema.fields.samplingModel.accepts(samplingModel) || (effort && samplingModel !== effort.samplingModel)) {
    throw new ControlError('incomplete', 'prepare', 'samplingModel');
  }
  return { samplingModel, effort, inherited };
}

export const prepareGrokBuildControls: ControlSource<
  GrokBuildControlMenu, GrokBuildControlSelection, GrokBuildControlField
>['prepare'] = ({ menu, selection, sessionId, requireBeforeInput }) => {
  if (menu.version !== 1) throw new ControlError('unsupported', 'prepare');
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw new ControlError('invalid', 'prepare');
  for (const key of Object.keys(selection)) {
    if (!selectable(key)) throw new ControlError('unsupported', 'prepare');
    if (!grokBuildControlSchema.fields[key].accepts(selection[key])) throw new ControlError('invalid', 'prepare', key);
  }
  for (const field of ['noAutoUpdate', 'webSettings', 'instructionFiles', 'nativeSources', 'sandboxProfile'] as const) {
    if (Object.hasOwn(selection, field) !== Object.hasOwn(menu, field) || selection[field] !== menu[field]) {
      throw new ControlError('stale', 'prepare', field);
    }
  }
  if (menu.sessionIdentity !== undefined && menu.sessionIdentity !== 'reserved' && menu.sessionIdentity !== 'provider-assigned') {
    throw new ControlError('unsupported', 'prepare', 'sessionIdentity');
  }
  const assigned = menu.sessionIdentity === 'provider-assigned';
  const identity = assigned ? 'sessionIdentity' : 'reservationId';
  const excluded = assigned ? 'reservationId' : 'sessionIdentity';
  if (Object.hasOwn(selection, excluded)) throw new ControlError('unsupported', 'prepare', excluded);
  for (const required of [identity, 'model'] as const) {
    if (!Object.hasOwn(selection, required)) throw new ControlError('incomplete', 'prepare', required);
  }
  if (selection.reservationId === sessionId) throw new ControlError('invalid', 'prepare', 'reservationId');
  if (!isGrokBuildControlModel(selection.model)) throw new ControlError('unsupported', 'prepare', 'model');
  if (selection.permissionMode !== undefined && !menu.permissionModes.includes(selection.permissionMode)) {
    throw new ControlError('unsupported', 'prepare', 'permissionMode');
  }
  for (const field of grokBuildLaunchOptions) {
    if (Object.hasOwn(selection, field) && !menu.launchOptions?.includes(field)) {
      throw new ControlError('unsupported', 'prepare', field);
    }
  }
  if (selection.disallowedTools?.some(id => !menu.toolIds?.includes(id))) {
    throw new ControlError('unsupported', 'prepare', 'disallowedTools');
  }
  if (selection.tools?.some(id => !menu.includedToolIds?.includes(id))) {
    throw new ControlError('unsupported', 'prepare', 'tools');
  }
  if (selection.denyRules?.some(rule => !menu.denyRules?.includes(rule))) {
    throw new ControlError('unsupported', 'prepare', 'denyRules');
  }
  const conflict = grokBuildConflictingOption(selection);
  if (conflict) throw new ControlError('invalid', 'prepare', conflict);
  const matching = menu.models.filter(row => row.id === selection.model);
  if (matching.length > 1) throw new ControlError('ambiguous', 'prepare', 'model');
  const model = matching[0] ?? unavailable(menu, 'model', selection);
  const { samplingModel, effort, inherited } = pair(model, selection, menu);
  const threshold = selection.autoCompactThresholdPercent;
  if ((threshold !== undefined && threshold !== model.autoCompactThresholdPercent)
    || (threshold === undefined && requireBeforeInput.includes('autoCompactThresholdPercent'))) {
    throw new ControlError('unsupported', 'prepare', 'autoCompactThresholdPercent');
  }
  for (const field of requireBeforeInput) {
    if (field === excluded || (field === 'instructionFiles' && !selection.instructionFiles)
      || !Object.hasOwn(grokBuildControlSchema.fields, field) || grokBuildControlSchema.fields[field].earliest !== 'before_input'
      || (field === 'effort' && !effort) || (field === 'resolvedModelId' && !model.resolvedModelId)) {
      throw new ControlError('unsupported', 'prepare', field);
    }
  }

  // A host supplies every visible selector. Inheritance must omit the wire value and the host selector together.
  const choices: Record<string, string> = { [modelKey]: model.id };
  if (!inherited && effort) choices[effortKey] = effort.id;
  const fields = Object.entries(choices).map(([key, currentValue]) => ({
    key, label: key, scope: 'session', applicationTiming: 'immediate', revision: 1, mutable: true,
    fieldKind: 'single_select', currentValue, options: [{ optionId: currentValue, label: currentValue }],
  }));
  const catalog = parseAgentConfigurationCatalog({ revision: GROK_BUILD_INTERACTION_CATALOG_REVISION, fields });
  return {
    catalog, sessionConfiguration: buildControlConfiguration(catalog, choices), interactionMode: 'default',
    fields: { ...selection, samplingModel, ...(!inherited && effort && { effortValue: effort.value }) },
  };
};
