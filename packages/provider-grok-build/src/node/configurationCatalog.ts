// ------------------------------------------------------------------------------------------------
//                configurationCatalog.ts - Grok configuration as the installed Grok offers it - Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_LABEL_MAX_LENGTH,
  AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH,
  AGENT_PROTOCOL_ID_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentConfigurationCatalog,
  type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions,
  type AgentConfigurationSelectionInput,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import { attachDependentOptions, type ProviderDependentOptionsRelation } from '@agen-ai/provider-kit';

import { grokBuildCredentialText } from './credentials.js';
import { grokBuildListedModel, type GrokBuildEffectiveSettings, type GrokBuildModel, type GrokBuildReasoningEffort } from './effectiveSettings.js';
import { GROK_BUILD_INTERACTION_CATALOG_REVISION } from './interactionCatalog.js';
import { containsGrokBuildSensitiveText } from './mapperPayloads.js';
import { publishGrokBuildConfigurationCatalog } from './publication.js';
import { boundGrokBuildText, displayText } from './displayText.js';

// ------------------------------------------------------------------------------------------------
//                Field Vocabulary
// ------------------------------------------------------------------------------------------------

export const GROK_BUILD_MODEL_CONFIGURATION_KEY = 'model';
export const GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY = 'reasoning_effort';
export const GROK_BUILD_PERMISSION_MODE_CONFIGURATION_KEY = 'permission_mode';
/** Leaves a setting to Grok: the member's Grok configuration, or the value Grok resolves itself. */
export const GROK_BUILD_DEFAULT_OPTION_ID = 'grok-default';
/** Stands for the session's choice when its id may not be shown; choosing it keeps that choice. */
const GROK_BUILD_SESSION_CHOICE_OPTION_ID = 'grok-session-choice';

export type GrokBuildConfigurationKey =
  | typeof GROK_BUILD_MODEL_CONFIGURATION_KEY
  | typeof GROK_BUILD_PERMISSION_MODE_CONFIGURATION_KEY
  | typeof GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY;

const GROK_BUILD_CONFIGURATION_FIELD_REVISION = 1;
type GrokOption = Readonly<{ optionId: string; label: string; description?: string }>;

const GROK_BUILD_CONFIGURATION_FIELDS = Object.freeze(([
  {
    key: GROK_BUILD_MODEL_CONFIGURATION_KEY,
    label: 'Model',
    description: 'The Grok model for subsequent turns, from the models the installed Grok lists.',
  },
  {
    key: GROK_BUILD_PERMISSION_MODE_CONFIGURATION_KEY,
    label: 'Permission mode',
    description: "Grok's own --permission-mode: when Grok asks before running tools.",
  },
  {
    key: GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY,
    label: 'Reasoning effort',
    description: 'The reasoning effort for subsequent turns, from the efforts the installed Grok lists for the model.',
  },
] as const).slice().sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key)));

export const GROK_BUILD_CONFIGURATION_FIELD_COUNT = GROK_BUILD_CONFIGURATION_FIELDS.length;

/** Grok's documented names for its permission modes. */
const PERMISSION_MODE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  default: 'Ask',
  auto: 'Auto',
  bypassPermissions: 'Always approve',
});

const UNLISTED_OPTION_DESCRIPTION = 'Not listed by the installed Grok for this setting; Grok decides whether it accepts it.';
const WITHHELD_OPTION_LABEL = 'Current choice';
const WITHHELD_OPTION_DESCRIPTION = "The session's current choice, whose id the provider does not show; choosing it keeps it.";

function isConfigurationKey(key: string): key is GrokBuildConfigurationKey {
  return GROK_BUILD_CONFIGURATION_FIELDS.some((field) => field.key === key);
}

// ------------------------------------------------------------------------------------------------
//                Session Selections
// ------------------------------------------------------------------------------------------------

export type GrokBuildSessionSelections = ReadonlyMap<GrokBuildConfigurationKey, string>;

/** Model, effort and permission ids are Grok's to judge; a missing field means Grok default. */
export function grokBuildSessionSelections(configuration: AgentSessionConfiguration): GrokBuildSessionSelections {
  if (configuration.kind === 'managed') return new Map();
  if (configuration.catalogRevision !== GROK_BUILD_INTERACTION_CATALOG_REVISION) {
    throw new Error('Grok Build requires the exact selectable configuration catalog.');
  }
  const selections = new Map<GrokBuildConfigurationKey, string>();
  for (const selection of configuration.selections) {
    if (!isConfigurationKey(selection.key)) throw new Error('Grok Build configuration contains an unknown field.');
    if (selection.fieldRevision !== GROK_BUILD_CONFIGURATION_FIELD_REVISION || selection.value.fieldKind !== 'single_select') {
      throw new Error(`Grok Build configuration ${selection.key} is stale.`);
    }
    selections.set(selection.key, selection.value.optionId);
  }
  return selections;
}

/** A real value the member chose, or undefined for Grok default. */
export function grokBuildSelectedValue(selections: GrokBuildSessionSelections, key: GrokBuildConfigurationKey): string | undefined {
  const value = selections.get(key);
  return value === undefined || value === GROK_BUILD_DEFAULT_OPTION_ID ? undefined : value;
}

/** The model a turn uses: the member's choice, else Grok's own model. */
export function grokBuildEffectiveModel(
  effective: GrokBuildEffectiveSettings | undefined,
  selections: GrokBuildSessionSelections,
): string | undefined {
  return grokBuildSelectedValue(selections, GROK_BUILD_MODEL_CONFIGURATION_KEY) ?? effective?.currentModel;
}

// ------------------------------------------------------------------------------------------------
//                Options
// ------------------------------------------------------------------------------------------------

function ownLabel(listed: Readonly<{ label: string }> | undefined, fallback: string | undefined): string | undefined {
  if (listed) return containsGrokBuildSensitiveText(listed.label) ? undefined : listed.label;
  return fallback === undefined || containsGrokBuildSensitiveText(fallback) ? undefined
    : displayText(fallback, 'configuration.default.label');
}

/** The label of the effort Grok applies to this model unless one is chosen. */
function ownEffortLabel(model: GrokBuildModel | undefined): string | undefined {
  return ownLabel(model?.reasoningEfforts.find((option) => option.effort === model.defaultReasoningEffort), model?.defaultReasoningEffort);
}

function ownValueLabel(
  key: GrokBuildConfigurationKey,
  effective: GrokBuildEffectiveSettings | undefined,
  selections: GrokBuildSessionSelections,
): string | undefined {
  if (key === GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY) {
    return ownEffortLabel(grokBuildListedModel(effective, grokBuildEffectiveModel(effective, selections)));
  }
  if (key !== GROK_BUILD_MODEL_CONFIGURATION_KEY) return undefined;
  if (effective?.currentModel && containsGrokBuildSensitiveText(effective.currentModel)) return undefined;
  return ownLabel(grokBuildListedModel(effective, effective?.currentModel), effective?.currentModel);
}

function withChoiceLabel(prefix: string, label: string): string {
  return `${prefix} (${boundGrokBuildText(label, AGENT_CONFIGURATION_LABEL_MAX_LENGTH - prefix.length - 3)})`;
}

function grokDefaultOption(key: GrokBuildConfigurationKey, own: string | undefined): GrokOption {
  if (own === undefined) {
    return {
      optionId: GROK_BUILD_DEFAULT_OPTION_ID,
      label: 'Grok default',
      description: key === GROK_BUILD_PERMISSION_MODE_CONFIGURATION_KEY
        ? "Grok uses its own permission mode: the member's Grok configuration, otherwise ask."
        : "Grok chooses this setting from the member's Grok configuration or its own defaults.",
    };
  }
  return {
    optionId: GROK_BUILD_DEFAULT_OPTION_ID,
    label: withChoiceLabel('Grok default', own),
    description: "Uses Grok's own value for this setting.",
  };
}

function listedOptions(
  key: GrokBuildConfigurationKey,
  effective: GrokBuildEffectiveSettings | undefined,
  selections: GrokBuildSessionSelections,
): readonly GrokOption[] {
  if (key === GROK_BUILD_PERMISSION_MODE_CONFIGURATION_KEY) {
    return (effective?.permissionModes ?? []).map((mode) => ({ optionId: mode,
      label: PERMISSION_MODE_LABELS[mode] ?? displayText(mode, 'configuration.permission.label') ?? 'Grok permission mode',
    }));
  }
  if (key === GROK_BUILD_MODEL_CONFIGURATION_KEY) {
    return (effective?.models ?? []).map(({ model, label, description }) => ({
      optionId: model, label, ...(description === undefined ? {} : { description }),
    }));
  }
  return (grokBuildListedModel(effective, grokBuildEffectiveModel(effective, selections))?.reasoningEfforts ?? []).map(effortOption);
}

function effortOption({ effort, label, description }: GrokBuildReasoningEffort): GrokOption {
  return { optionId: effort, label, ...(description === undefined ? {} : { description }) };
}

/** A listed id that is reserved or may not be shown is never offered. */
function isWithheldOptionId(optionId: string): boolean {
  return optionId === GROK_BUILD_DEFAULT_OPTION_ID || optionId === GROK_BUILD_SESSION_CHOICE_OPTION_ID
    || containsGrokBuildSensitiveText(optionId);
}

/** The session's own choice, under its id or, when that may not be shown, under an alias with its text redacted. */
function sessionChoiceOption(choice: string): GrokOption {
  const label = displayText(choice, 'configuration.sessionChoice.label');
  if (!containsGrokBuildSensitiveText(choice)) {
    return { optionId: choice, label: label ?? 'Grok selection', description: UNLISTED_OPTION_DESCRIPTION };
  }
  return {
    optionId: GROK_BUILD_SESSION_CHOICE_OPTION_ID,
    label: label ? withChoiceLabel(WITHHELD_OPTION_LABEL, label) : WITHHELD_OPTION_LABEL,
    description: WITHHELD_OPTION_DESCRIPTION,
  };
}

// ------------------------------------------------------------------------------------------------
//                Per-Model Efforts
// ------------------------------------------------------------------------------------------------

/** Text that a credential registered since Grok listed it would now redact. */
function carriesCredential(text: string | undefined): boolean {
  return text !== undefined && grokBuildCredentialText(text) !== text;
}

/**
 * The model's whole effort menu as the effort field offers it with that model, or none when Grok's menu is
 * incomplete or any effort could not be offered: a withheld, overlong or credential-bearing id, or wording,
 * including the composed Grok default label, that a credential registered since Grok listed it would now redact.
 */
function reasoningEffortEntry(model: GrokBuildModel): AgentConfigurationDependentOptions | undefined {
  const efforts = model.reasoningEfforts;
  if (!model.reasoningEffortsComplete || efforts.some(({ effort, label, description }) =>
    isWithheldOptionId(effort) || effort.length > AGENT_PROTOCOL_ID_MAX_LENGTH
    || [effort, label, description].some(carriesCredential))) return undefined;
  const sentinel = grokDefaultOption(GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY, ownEffortLabel(model));
  if ([sentinel.label, sentinel.description].some(carriesCredential)) return undefined;
  const marked = model.markedDefaultReasoningEffort;
  return {
    fieldKey: GROK_BUILD_REASONING_EFFORT_CONFIGURATION_KEY,
    options: [sentinel, ...efforts.map(effortOption)],
    ...(marked !== undefined && efforts.some(({ effort }) => effort === marked) ? { defaultOptionId: marked } : {}),
  };
}

/** Grok default runs a model not known in advance, so it has no menu; the alias stands for the session's chosen model. */
function reasoningEffortRelations(catalog: AgentConfigurationCatalog, effective: GrokBuildEffectiveSettings | undefined,
  selections: GrokBuildSessionSelections): ProviderDependentOptionsRelation[] {
  const field = catalog.fields.find(({ key }) => key === GROK_BUILD_MODEL_CONFIGURATION_KEY);
  if (field?.fieldKind !== 'single_select') return [];
  const entries = new Map<string, readonly AgentConfigurationDependentOptions[]>();
  for (const { optionId } of field.options) {
    const model = optionId === GROK_BUILD_DEFAULT_OPTION_ID ? undefined : grokBuildListedModel(effective,
      optionId === GROK_BUILD_SESSION_CHOICE_OPTION_ID ? selections.get(GROK_BUILD_MODEL_CONFIGURATION_KEY) : optionId);
    const entry = model && reasoningEffortEntry(model);
    if (entry) entries.set(optionId, [entry]);
  }
  return [{ controllingKey: GROK_BUILD_MODEL_CONFIGURATION_KEY, entries, priority: [field.currentValue] }];
}

// ------------------------------------------------------------------------------------------------
//                Catalog
// ------------------------------------------------------------------------------------------------

/**
 * Options are the installed Grok's own: its models, the efforts it lists for the model in effect, and
 * the permission modes `grok agent stdio` honors. Each field also offers Grok default, the current value
 * until the member chooses another. A session's choice the list no longer names stays offered. A listed
 * id that carries a secret or a credential URL is never offered; such a session choice is offered under an
 * alias. Each model option whose menu is known also carries its own efforts. Every catalog leaves through
 * the publication boundary.
 */
export function createGrokBuildConfigurationCatalog(input: Readonly<{
  effective?: GrokBuildEffectiveSettings | undefined;
  configuration?: AgentSessionConfiguration;
}> = {}): AgentConfigurationCatalog {
  const selections = input.configuration ? grokBuildSessionSelections(input.configuration) : new Map();
  const fields = GROK_BUILD_CONFIGURATION_FIELDS.map((field) => {
    const choice = selections.get(field.key);
    const options = new Map<string, GrokOption>([
      [GROK_BUILD_DEFAULT_OPTION_ID, grokDefaultOption(field.key, ownValueLabel(field.key, input.effective, selections))],
    ]);
    const current = choice === undefined || choice === GROK_BUILD_DEFAULT_OPTION_ID ? undefined : sessionChoiceOption(choice);
    if (current) options.set(current.optionId, current);
    for (const option of listedOptions(field.key, input.effective, selections)) {
      if (isWithheldOptionId(option.optionId)) continue;
      if (!options.has(option.optionId) && options.size >= AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) continue;
      options.set(option.optionId, option);
    }
    const currentValue = current?.optionId ?? GROK_BUILD_DEFAULT_OPTION_ID;
    return {
      key: field.key,
      revision: GROK_BUILD_CONFIGURATION_FIELD_REVISION,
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
  const catalog = parseAgentConfigurationCatalog({ revision: GROK_BUILD_INTERACTION_CATALOG_REVISION, fields });
  return publishGrokBuildConfigurationCatalog(attachDependentOptions(catalog, reasoningEffortRelations(catalog, input.effective, selections)));
}

export function applyGrokBuildConfigurationSelection(
  configuration: AgentSessionConfiguration,
  selection: AgentConfigurationSelectionInput,
  catalog: AgentConfigurationCatalog,
): AgentSessionConfiguration {
  if (
    selection.expectedCatalogRevision !== GROK_BUILD_INTERACTION_CATALOG_REVISION
    || selection.expectedFieldRevision !== GROK_BUILD_CONFIGURATION_FIELD_REVISION
    || selection.value.fieldKind !== 'single_select'
  ) {
    throw new Error('Grok Build configuration selection is stale or malformed.');
  }
  const optionId = selection.value.optionId;
  const field = catalog.fields.find(({ key }) => key === selection.key);
  if (field?.fieldKind !== 'single_select' || !field.options.some((option) => option.optionId === optionId)) {
    throw new Error('Grok Build configuration selection is not offered.');
  }
  if (configuration.kind !== 'selected') throw new Error('Grok Build requires selectable session configuration.');
  // The alias selects the withheld choice again, so Grok keeps receiving its own id.
  if (optionId === GROK_BUILD_SESSION_CHOICE_OPTION_ID && field.currentValue === optionId) return configuration;
  const next = Object.freeze({ key: selection.key, fieldRevision: selection.expectedFieldRevision, value: selection.value });
  return Object.freeze({
    ...configuration,
    selections: Object.freeze([
      ...configuration.selections.filter((entry) => entry.key !== selection.key),
      next,
    ].sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key))),
  });
}
