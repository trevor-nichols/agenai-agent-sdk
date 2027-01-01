// ------------------------------------------------------------------------------------------------
//                controlPreparation.ts - Validate Cursor choices and project only approved host selectors
// ------------------------------------------------------------------------------------------------

import { compareStringsByUnicodeCodePoint, parseAgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { ControlError } from '@agen-ai/provider-kit';
import { buildControlConfiguration, type ControlSource } from '@agen-ai/provider-kit/node';

import { cursorControlSchema } from '../controlReceipt.js';
import { cursorControlFields, type CursorControlField, type CursorControlMenu, type CursorControlSelection } from '../controlTypes.js';
import { CURSOR_CONFIGURATION_FIELDS as keys } from '../index.js';
import { resolveCursorVariant } from './variants.js';

function selectable(key: string): key is keyof CursorControlSelection {
  return key !== 'structuredOutput' && Object.hasOwn(cursorControlFields, key);
}

function validate(menu: CursorControlMenu, selection: CursorControlSelection) {
  if (menu.version !== 1) throw new ControlError('unsupported', 'prepare');
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) throw new ControlError('invalid', 'prepare');
  for (const key of Object.keys(selection)) {
    if (!selectable(key)) throw new ControlError('invalid', 'prepare');
    if (!cursorControlSchema.fields[key].accepts(selection[key])) throw new ControlError('invalid', 'prepare', key);
  }
  if (!Object.hasOwn(selection, 'model')) throw new ControlError('invalid', 'prepare', 'model');
  resolveCursorVariant(menu, selection.model);
  for (const key of ['tools', 'disallowedTools'] as const) {
    if (selection[key]?.some(name => !menu.tools.includes(name))) throw new ControlError('unsupported', 'prepare', key);
  }
  if (selection.settingSources?.some(name => !menu.settingSources.includes(name))) {
    throw new ControlError('unsupported', 'prepare', 'settingSources');
  }
  if (selection.sandboxEnabled !== undefined && !menu.sandboxEnabled.includes(selection.sandboxEnabled)) {
    throw new ControlError('unsupported', 'prepare', 'sandboxEnabled');
  }
  if (selection.mode && !menu.modes.includes(selection.mode)) throw new ControlError('unsupported', 'prepare', 'mode');
  for (const key of ['maxSteps', 'maxOutputTokens', 'toolApproval', 'mcpElicitation', 'abortOnCancel'] as const) {
    if (Object.hasOwn(selection, key) && menu.runOptions?.[key] !== true) throw new ControlError('unsupported', 'prepare', key);
  }
}

// Host selectors are sorted, while the private selection retains pair order, explicit [] and Max.
// Omitted values stay out of the catalog because the host fills defaults for all listed fields.
function approvedCatalog({ model, autoReview }: CursorControlSelection) {
  const choices: Record<string, string> = { [keys.model]: model.id };
  if (autoReview !== undefined) choices[keys.autoReview] = autoReview ? 'enabled' : 'disabled';
  for (const { id, value } of model.params ?? []) choices[keys.parameterPrefix + id] = value;
  const fields = Object.keys(choices).sort(compareStringsByUnicodeCodePoint).map(key => ({
    key, revision: 1, label: key, scope: 'session', applicationTiming: 'immediate', mutable: true,
    fieldKind: 'single_select', currentValue: choices[key], options: [{ optionId: choices[key], label: choices[key] }],
  }));
  const catalog = parseAgentConfigurationCatalog({ revision: 1, fields });
  return { catalog, sessionConfiguration: buildControlConfiguration(catalog, choices) };
}

export const prepareCursorControls: ControlSource<CursorControlMenu, CursorControlSelection, CursorControlField>['prepare'] =
  ({ menu, selection, requireBeforeInput, structuredOutput }) => {
    validate(menu, selection);
    if (structuredOutput !== undefined) {
      const eligible = menu.runOptions?.structuredOutputModels;
      if (structuredOutput !== 'turn' || !Array.isArray(eligible) || !eligible.includes(selection.model.id)) {
        throw new ControlError('unsupported', 'prepare', 'structuredOutput');
      }
    }
    for (const field of requireBeforeInput) {
      if (!selectable(field) || cursorControlFields[field].earliest !== 'before_input') {
        throw new ControlError('unsupported', 'prepare', field);
      }
    }
    // Only the kit can approve a private output schema. The portable marker identifies the send option.
    const fields = structuredOutput === 'turn' ? { ...selection, structuredOutput: true } : selection;
    return { ...approvedCatalog(selection), interactionMode: selection.mode === 'plan' ? 'plan' : 'default', fields };
  };
