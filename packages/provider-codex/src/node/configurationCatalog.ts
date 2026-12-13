// ------------------------------------------------------------------------------------------------
//                configurationCatalog.ts - Codex configuration as the installed Codex offers it - Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentConfigurationCatalog,
  type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions,
  type AgentConfigurationSelectionInput,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import { attachDependentOptions } from '@agen-ai/provider-kit';

import { CodexUnsupportedError } from './client/unoffered.js';
import {
  CODEX_DEFAULT_OPTION_ID,
  CODEX_MODEL_CONFIGURATION_KEY,
  CODEX_REASONING_EFFORT_CONFIGURATION_KEY,
  codexDefaultOption,
  codexReasoningEffortEntry,
  listedOptions,
  ownValueLabel,
  permissionOptions,
  type CodexOption,
} from './configurationOptions.js';
import { markCodexFieldProjection } from './credentialBoundary.js';
import {
  codexDefaultModel,
  codexListedModel,
  codexSettingsWordingEpoch,
  type CodexConfigurationKey,
  type CodexEffectiveSettings,
} from './effectiveSettings.js';
import { CODEX_INTERACTION_CATALOG_REVISION } from './interactionCatalog.js';
import {
  CODEX_NATIVE_PERMISSION_FIELDS,
  CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY,
  CODEX_SANDBOX_MODE_CONFIGURATION_KEY,
} from './permissionProfile.js';

// ------------------------------------------------------------------------------------------------
//                Field Vocabulary
// ------------------------------------------------------------------------------------------------

export { CODEX_DEFAULT_OPTION_ID, CODEX_MODEL_CONFIGURATION_KEY, CODEX_REASONING_EFFORT_CONFIGURATION_KEY } from './configurationOptions.js';

const CODEX_CONFIGURATION_FIELD_REVISION = 1;

interface CodexFieldDefinition {
  readonly key: CodexConfigurationKey;
  readonly label: string;
  readonly description: string;
}

const CODEX_CONFIGURATION_FIELDS: readonly CodexFieldDefinition[] = Object.freeze(([
  ...CODEX_NATIVE_PERMISSION_FIELDS.map(({ key, label, description }) => ({ key, label, description })),
  {
    key: CODEX_MODEL_CONFIGURATION_KEY,
    label: 'Model',
    description: 'The Codex model for subsequent turns, from the models the installed Codex lists.',
  },
  {
    key: CODEX_REASONING_EFFORT_CONFIGURATION_KEY,
    label: 'Reasoning effort',
    description: 'The reasoning effort for subsequent turns, from the efforts the installed Codex lists for the model.',
  },
  {
    key: CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY,
    label: 'Permission profile',
    description: 'The named Codex permissions profile for subsequent turns, from the profiles the installed Codex allows '
      + '(Codex permissions). Codex does not combine a profile with a sandbox mode.',
  },
] satisfies CodexFieldDefinition[]).sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key)));

const UNLISTED_OPTION_DESCRIPTION = 'Not listed by the installed Codex for this setting; Codex decides whether it accepts it.';

function fieldFor(key: string): CodexFieldDefinition | undefined {
  return CODEX_CONFIGURATION_FIELDS.find((field) => field.key === key);
}

// ------------------------------------------------------------------------------------------------
//                Session Selections
// ------------------------------------------------------------------------------------------------

export type CodexSessionSelections = ReadonlyMap<CodexConfigurationKey, string>;

export const CODEX_PERMISSION_PROFILE_WITH_SANDBOX_MODE = 'codex_permission_profile_with_sandbox_mode';

export function codexSelectionChosen(selections: CodexSessionSelections, key: CodexConfigurationKey): boolean {
  return (selections.get(key) ?? CODEX_DEFAULT_OPTION_ID) !== CODEX_DEFAULT_OPTION_ID;
}

/**
 * Model, effort and profile ids are Codex's to judge; approval, reviewer and sandbox ids must be Codex's
 * own values. Codex refuses a profile combined with a sandbox mode, so that configuration is refused.
 */
export function codexSessionSelections(configuration: AgentSessionConfiguration): CodexSessionSelections {
  if (configuration.kind !== 'selected' || configuration.catalogRevision !== CODEX_INTERACTION_CATALOG_REVISION) {
    throw new Error('Codex requires the exact selectable configuration catalog.');
  }
  const selections = new Map<CodexConfigurationKey, string>();
  for (const selection of configuration.selections) {
    const field = fieldFor(selection.key);
    if (!field) throw new Error('Codex configuration contains an unknown field.');
    if (selection.fieldRevision !== CODEX_CONFIGURATION_FIELD_REVISION || selection.value.fieldKind !== 'single_select') {
      throw new Error(`Codex configuration ${selection.key} is stale.`);
    }
    const optionId = selection.value.optionId;
    const native = permissionOptions(field.key);
    if (native && optionId !== CODEX_DEFAULT_OPTION_ID && !native.some((option) => option.optionId === optionId)) {
      throw new Error(`Codex ${field.key} selection is not a Codex value.`);
    }
    selections.set(field.key, optionId);
  }
  if (
    codexSelectionChosen(selections, CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY)
    && codexSelectionChosen(selections, CODEX_SANDBOX_MODE_CONFIGURATION_KEY)
  ) {
    throw new CodexUnsupportedError(CODEX_PERMISSION_PROFILE_WITH_SANDBOX_MODE,
      'Codex cannot combine a permission profile with a sandbox mode; return one of them to Codex default.');
  }
  return selections;
}

export function assertCodexSessionConfiguration(configuration: AgentSessionConfiguration): void {
  const selections = codexSessionSelections(configuration);
  for (const key of [CODEX_MODEL_CONFIGURATION_KEY, CODEX_REASONING_EFFORT_CONFIGURATION_KEY] as const) {
    if (!selections.has(key)) throw new Error(`Codex configuration ${key} is missing.`);
  }
}

/** The model a turn uses: the member's choice, else the configured model, else Codex's default model. */
export function codexEffectiveModel(
  effective: CodexEffectiveSettings | undefined,
  selections: CodexSessionSelections,
): string | undefined {
  const selected = selections.get(CODEX_MODEL_CONFIGURATION_KEY);
  if (selected !== undefined && selected !== CODEX_DEFAULT_OPTION_ID) return selected;
  const configured = effective?.configured.model;
  return typeof configured === 'string' ? configured : codexDefaultModel(effective)?.model;
}

// ------------------------------------------------------------------------------------------------
//                Catalog
// ------------------------------------------------------------------------------------------------

/**
 * Model and profile options are the installed Codex's own lists; effort options are those it lists for
 * the model in effect. Each field also offers Codex default, the current value until the member chooses
 * another. A session's choice the list no longer names stays offered, so a stored selection remains
 * valid. A Codex without `permissionProfile/list` has no profile field unless the session chose one.
 */
export function createCodexConfigurationCatalog(input: Readonly<{
  effective?: CodexEffectiveSettings | undefined;
  configuration?: AgentSessionConfiguration;
}> = {}): AgentConfigurationCatalog {
  const { effective, configuration } = input;
  const flat = createCodexFlatConfigurationCatalog(effective, configuration);
  const catalog = effective ? withModelEffortEntries(flat, effective) : flat;
  const wordingEpoch = effective && codexSettingsWordingEpoch(effective);
  if (wordingEpoch) {
    for (const field of catalog.fields) {
      if (field.fieldKind !== 'single_select') continue;
      for (const option of field.options) {
        markCodexFieldProjection(option, ['label', 'description'], wordingEpoch);
        for (const entry of option.dependentOptions ?? []) {
          for (const descriptor of entry.options) markCodexFieldProjection(descriptor, ['label', 'description'], wordingEpoch);
        }
      }
    }
  }
  return catalog;
}

function withModelEffortEntries(flat: AgentConfigurationCatalog, effective: CodexEffectiveSettings): AgentConfigurationCatalog {
  const modelField = flat.fields.find(({ key }) => key === CODEX_MODEL_CONFIGURATION_KEY);
  if (modelField?.fieldKind !== 'single_select') return flat;
  const entries = new Map<string, readonly AgentConfigurationDependentOptions[]>();
  for (const { optionId } of modelField.options) {
    if (optionId === CODEX_DEFAULT_OPTION_ID) continue;
    const model = codexListedModel(effective, optionId);
    const entry = model && codexReasoningEffortEntry(effective, model);
    if (entry) entries.set(optionId, [entry]);
  }
  return entries.size === 0 ? flat : attachDependentOptions(flat, [{
    controllingKey: modelField.key,
    entries,
    priority: modelField.currentValue === CODEX_DEFAULT_OPTION_ID ? [] : [modelField.currentValue],
  }]);
}

function createCodexFlatConfigurationCatalog(
  effective: CodexEffectiveSettings | undefined,
  configuration: AgentSessionConfiguration | undefined,
): AgentConfigurationCatalog {
  const selections: CodexSessionSelections = configuration ? codexSessionSelections(configuration) : new Map();
  const modelInEffect = codexListedModel(effective, codexEffectiveModel(effective, selections));
  const offered = CODEX_CONFIGURATION_FIELDS.filter(({ key }) => key !== CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY
    || effective?.permissionProfiles !== 'unoffered' || codexSelectionChosen(selections, key));
  const fields = offered.map((field) => {
    const currentValue = selections.get(field.key) ?? CODEX_DEFAULT_OPTION_ID;
    const options = new Map<string, CodexOption>([
      [CODEX_DEFAULT_OPTION_ID, codexDefaultOption(field.key, ownValueLabel(field.key, effective, modelInEffect))],
    ]);
    if (currentValue !== CODEX_DEFAULT_OPTION_ID) {
      options.set(currentValue, { optionId: currentValue, label: currentValue, description: UNLISTED_OPTION_DESCRIPTION });
    }
    for (const option of listedOptions(field.key, effective, modelInEffect)) {
      if (option.optionId === CODEX_DEFAULT_OPTION_ID) continue;
      if (!options.has(option.optionId) && options.size >= AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) continue;
      options.set(option.optionId, option);
    }
    return {
      key: field.key,
      revision: CODEX_CONFIGURATION_FIELD_REVISION,
      label: field.label,
      description: field.description,
      scope: 'session',
      applicationTiming: 'immediate',
      mutable: true,
      fieldKind: 'single_select',
      currentValue,
      options: [...options.values()].sort((left, right) => compareStringsByUnicodeCodePoint(left.optionId, right.optionId)),
    } as const;
  });
  return parseAgentConfigurationCatalog({ revision: CODEX_INTERACTION_CATALOG_REVISION, fields });
}

export function applyCodexConfigurationSelection(
  configuration: AgentSessionConfiguration,
  selection: AgentConfigurationSelectionInput,
  effective?: CodexEffectiveSettings,
): AgentSessionConfiguration {
  if (
    selection.expectedCatalogRevision !== CODEX_INTERACTION_CATALOG_REVISION
    || selection.expectedFieldRevision !== CODEX_CONFIGURATION_FIELD_REVISION
    || selection.value.fieldKind !== 'single_select'
  ) {
    throw new Error('Codex configuration selection is stale or malformed.');
  }
  const optionId = selection.value.optionId;
  const field = createCodexFlatConfigurationCatalog(effective, configuration)
    .fields.find(({ key }) => key === selection.key);
  if (field?.fieldKind !== 'single_select' || !field.options.some((option) => option.optionId === optionId)) {
    throw new Error('Codex configuration selection is not offered.');
  }
  if (configuration.kind !== 'selected') throw new Error('Codex requires selectable session configuration.');
  const next = Object.freeze({ key: selection.key, fieldRevision: selection.expectedFieldRevision, value: selection.value });
  const applied: AgentSessionConfiguration = Object.freeze({
    ...configuration,
    selections: Object.freeze([
      ...configuration.selections.filter((entry) => entry.key !== selection.key),
      next,
    ].sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key))),
  });
  codexSessionSelections(applied);
  return applied;
}
