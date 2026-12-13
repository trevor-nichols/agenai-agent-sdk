// ------------------------------------------------------------------------------------------------
//                configurationCatalog.ts - OpenCode configuration as the installed OpenCode offers it
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_LABEL_MAX_LENGTH,
  AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH,
  AGENT_PROTOCOL_ID_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentConfigurationCatalog,
  type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions,
  type AgentConfigurationOptionDescriptor,
  type AgentConfigurationSelectionInput,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import { attachDependentOptions } from '@agen-ai/provider-kit';

import { openCodeBuilt, openCodeFittedOf, openCodeHoldFitted, openCodeMoveFitted, openCodeSettleDraft, type OpenCodeDraft } from './fittedPositions.js';
import type { OpenCodeDisplay } from './displayText.js';
import { openCodeListedModel, type OpenCodeEffectiveSettings, type OpenCodeListedModel } from './effectiveSettings.js';
import { OPENCODE_CONFIGURATION_CATALOG_REVISION } from './interactionCatalog.js';
import { openCodeApplicationText, type OpenCodeRawText } from './raw.js';

// ------------------------------------------------------------------------------------------------
//                Field Vocabulary
// ------------------------------------------------------------------------------------------------

export const OPENCODE_AGENT_CONFIGURATION_KEY = 'agent';
export const OPENCODE_MODEL_CONFIGURATION_KEY = 'model';
export const OPENCODE_VARIANT_CONFIGURATION_KEY = 'variant';
/** Leaves a setting to OpenCode: the user's OpenCode configuration, or the value OpenCode resolves itself. */
export const OPENCODE_DEFAULT_OPTION_ID = 'opencode-default';
/** Stands for the session's choice when its id may not be shown; choosing it keeps that choice. */

export type OpenCodeConfigurationKey =
  | typeof OPENCODE_AGENT_CONFIGURATION_KEY | typeof OPENCODE_MODEL_CONFIGURATION_KEY | typeof OPENCODE_VARIANT_CONFIGURATION_KEY;

const OPENCODE_CONFIGURATION_FIELD_REVISION = 1;

const FIELDS = Object.freeze([
  { key: OPENCODE_AGENT_CONFIGURATION_KEY, label: 'Agent', description: 'The OpenCode primary agent for subsequent turns, from the agents the installed OpenCode lists.' },
  { key: OPENCODE_MODEL_CONFIGURATION_KEY, label: 'Model', description: 'The model for subsequent turns, from the models the installed OpenCode lists.' },
  { key: OPENCODE_VARIANT_CONFIGURATION_KEY, label: 'Variant', description: 'The model variant (such as reasoning effort) for subsequent turns, from the variants OpenCode lists for the model.' },
] as const);


type Option = Pick<AgentConfigurationOptionDescriptor, 'optionId'> & OpenCodeDraft<Omit<AgentConfigurationOptionDescriptor, 'optionId'>>;

/**
 * The Agent Protocol's bound on an option id (its canonical id: 1 to 256 characters, no control character, no
 * surrounding whitespace). OpenCode's ids are read by OpenCode's own rule; one past this bound is listed, not offered.
 */
const PROTOCOL_OPTION_ID = /^(?![\s\S]*[\u0000-\u001F\u007F-\u009F])\S(?:[\s\S]*\S)?$/u;
const offerable = (id: string) => id.length <= AGENT_PROTOCOL_ID_MAX_LENGTH && PROTOCOL_OPTION_ID.test(id);
const byOptionId = (left: Option, right: Option) => compareStringsByUnicodeCodePoint(left.optionId, right.optionId);

const UNLISTED_DESCRIPTION = 'Not listed by the installed OpenCode for this setting; OpenCode decides whether it accepts it.';
const CHOICE_LABEL = 'Current choice';

function isConfigurationKey(key: string): key is OpenCodeConfigurationKey {
  return FIELDS.some((field) => field.key === key);
}

// ------------------------------------------------------------------------------------------------
//                Session Selections
// ------------------------------------------------------------------------------------------------

export type OpenCodeSessionSelections = ReadonlyMap<OpenCodeConfigurationKey, string>;

/** Agent, model and variant ids are OpenCode's to judge; a missing field means OpenCode default. */
/** `resolve` routes an option id the catalog published as an alias back to OpenCode's value. */
export function openCodeSessionSelections(configuration: AgentSessionConfiguration): OpenCodeSessionSelections {
  if (configuration.kind === 'managed') return new Map();
  if (configuration.catalogRevision !== OPENCODE_CONFIGURATION_CATALOG_REVISION) {
    throw new Error('OpenCode requires the exact selectable configuration catalog.');
  }
  const selections = new Map<OpenCodeConfigurationKey, string>();
  for (const selection of configuration.selections) {
    if (!isConfigurationKey(selection.key)) throw new Error('OpenCode configuration contains an unknown field.');
    if (selection.fieldRevision !== OPENCODE_CONFIGURATION_FIELD_REVISION || selection.value.fieldKind !== 'single_select') {
      throw new Error(`OpenCode configuration ${selection.key} is stale.`);
    }
    selections.set(selection.key, selection.value.optionId);
  }
  return selections;
}

/** A real value the member chose, or undefined for OpenCode default. */
export function openCodeSelectedValue(selections: OpenCodeSessionSelections, key: OpenCodeConfigurationKey): string | undefined {
  const value = selections.get(key);
  return value === undefined || value === OPENCODE_DEFAULT_OPTION_ID ? undefined : value;
}

// ------------------------------------------------------------------------------------------------
//                Options
// ------------------------------------------------------------------------------------------------

/** OpenCode's own name for the value it uses by default, as OpenCode wrote it. */
function ownValue(key: OpenCodeConfigurationKey, effective: OpenCodeEffectiveSettings | undefined): OpenCodeRawText | undefined {
  if (key === OPENCODE_AGENT_CONFIGURATION_KEY) {
    const agent = effective?.agents.find((candidate) => candidate.id === effective.defaultAgent);
    return agent?.name ?? effective?.defaultAgent;
  }
  return key === OPENCODE_MODEL_CONFIGURATION_KEY ? effective?.defaultModel?.name : undefined;
}

const DEFAULT_LABEL = 'OpenCode default';
const DEFAULT_NAME_MAX = AGENT_CONFIGURATION_LABEL_MAX_LENGTH - `${DEFAULT_LABEL} ()`.length;

/** `OpenCode default (<OpenCode's name>)` within the protocol's label bound, or plain when the policy refuses the name. */
function defaultOption(key: OpenCodeConfigurationKey, own: OpenCodeRawText | undefined, display: OpenCodeDisplay): Option {
  const name = own === undefined ? undefined : display.text(own, DEFAULT_NAME_MAX, 'configuration.default');
  return name === undefined
    ? { optionId: OPENCODE_DEFAULT_OPTION_ID, label: DEFAULT_LABEL,
        description: "OpenCode chooses this setting from the user's OpenCode configuration or its own defaults." }
    : { optionId: OPENCODE_DEFAULT_OPTION_ID, label: display.compose`OpenCode default (${name})`, description: `Uses OpenCode's own ${key} for this setting.` };
}

function modelOption(model: NonNullable<OpenCodeEffectiveSettings['defaultModel']>): Option {
  return { optionId: model.ref, label: model.label, ...(model.description ? { description: model.description } : {}) };
}

function variantOption(variant: OpenCodeRawText, display: OpenCodeDisplay): Option {
  return { optionId: variant, label: display.text(variant, AGENT_CONFIGURATION_LABEL_MAX_LENGTH, 'variant.label') ?? 'OpenCode variant' };
}

/**
 * The model the variant field describes: the one chosen; under OpenCode default the one the session's record holds
 * (`held`), OpenCode's own when the record holds none, and none at all when the record is unknown (`null`). Without a
 * session record (an instance's catalog), OpenCode's own.
 */
function variantModel(selections: OpenCodeSessionSelections, effective: OpenCodeEffectiveSettings | undefined, held: string | null | undefined) {
  return openCodeSelectedValue(selections, OPENCODE_MODEL_CONFIGURATION_KEY) ?? (held === null ? undefined : held ?? effective?.defaultModel?.ref);
}

function listedOptions(key: OpenCodeConfigurationKey, effective: OpenCodeEffectiveSettings | undefined,
  selections: OpenCodeSessionSelections, display: OpenCodeDisplay, held: string | null | undefined): readonly Option[] {
  if (key === OPENCODE_AGENT_CONFIGURATION_KEY) {
    return (effective?.agents ?? []).map((agent) => ({ optionId: agent.id, label: agent.label, ...(agent.description ? { description: agent.description } : {}) }));
  }
  if (key === OPENCODE_MODEL_CONFIGURATION_KEY) return (effective?.models ?? []).map(modelOption);
  const model = openCodeListedModel(effective, variantModel(selections, effective, held));
  return (model?.variants ?? []).map((variant) => variantOption(variant, display));
}

/** A listed model's complete variant menu, every id offerable and the menu within the option bound; undefined when it is not known. */
export function openCodeVariantMenu(model: OpenCodeListedModel | undefined): readonly OpenCodeRawText[] | undefined {
  if (!model?.variantsComplete || model.variants.length + 1 > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH
    || model.variants.some((id) => id === OPENCODE_DEFAULT_OPTION_ID || !offerable(id))) return undefined;
  return model.variants;
}

function preferredModelRefs(effective: OpenCodeEffectiveSettings): readonly OpenCodeRawText[] {
  return [...(effective.defaultModel ? [effective.defaultModel.ref] : []), ...(effective.preferredModels ?? [])];
}

/** Listed models OpenCode prefers: its default, then the member's favorites and recents from its picker. */
function preferredOptions(key: OpenCodeConfigurationKey, effective: OpenCodeEffectiveSettings | undefined): readonly Option[] {
  if (key !== OPENCODE_MODEL_CONFIGURATION_KEY || !effective) return [];
  const listed = new Map<string, OpenCodeListedModel>(effective.models.map((model) => [model.ref, model]));
  return preferredModelRefs(effective).flatMap((ref) => {
    const model = listed.get(ref);
    return model ? [modelOption(model)] : [];
  });
}

/** A session's choice the list no longer names, by its own id; its label the display's, or the fixed one. */
function sessionChoiceOption(choice: string, display: OpenCodeDisplay): Option {
  return { optionId: choice, label: display.text(openCodeApplicationText(choice), AGENT_CONFIGURATION_LABEL_MAX_LENGTH, 'configuration.label') ?? CHOICE_LABEL,
    description: UNLISTED_DESCRIPTION };
}

// ------------------------------------------------------------------------------------------------
//                Catalog
// ------------------------------------------------------------------------------------------------

type CatalogInput = Readonly<{
  display: OpenCodeDisplay;
  effective?: OpenCodeEffectiveSettings | undefined;
  configuration?: AgentSessionConfiguration;
  /** The `provider/model` the session's record holds, `null` when it is unknown; absent when the record holds none or was not read. */
  held?: string | null;
}>;

/**
 * Options are the installed OpenCode's own: its primary agents, its models and the variants it lists for
 * the model in effect, by OpenCode's own ids (never shown to the display policy), labelled with OpenCode's own names
 * or, where the policy refuses one, a fixed label. Each field also offers OpenCode default, the current value until
 * the user chooses another. A session's choice the list no longer names stays offered. Up to the protocol's
 * 100 options per field, options are kept in this order: OpenCode default, the session's choice, the listed
 * models OpenCode prefers (its default model, then the user's favorites and recents), then OpenCode's own
 * list order. They are published in code-point order. Every catalog leaves through the publication boundary.
 */
export function createOpenCodeConfigurationCatalog(input: CatalogInput): AgentConfigurationCatalog {
  const { display, effective } = input;
  const built = buildOpenCodeConfigurationCatalog(input);
  return display.publishConfigurationCatalog(effective ? attachVariantEntries(built, effective, display) : built);
}

function buildOpenCodeConfigurationCatalog({ display, effective, configuration, held }: CatalogInput): AgentConfigurationCatalog {
  const selections = configuration ? openCodeSessionSelections(configuration) : new Map<OpenCodeConfigurationKey, string>();
  const fields = FIELDS.map((field) => {
    const choice = selections.get(field.key);
    const options = new Map<string, Option>([[OPENCODE_DEFAULT_OPTION_ID, defaultOption(field.key, ownValue(field.key, effective), display)]]);
    const candidates = [...preferredOptions(field.key, effective), ...listedOptions(field.key, effective, selections, display, held)]
      .filter(({ optionId }) => offerable(optionId));
    // A choice OpenCode lists keeps OpenCode's own label and description; the fallback is for one it no longer lists.
    const current = choice === undefined || choice === OPENCODE_DEFAULT_OPTION_ID ? undefined
      : candidates.find((option) => option.optionId === choice) ?? sessionChoiceOption(choice, display);
    if (current) options.set(current.optionId, current);
    for (const option of candidates) {
      if (options.size >= AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) break;
      if (!options.has(option.optionId)) options.set(option.optionId, option);
    }
    return {
      key: field.key,
      revision: OPENCODE_CONFIGURATION_FIELD_REVISION,
      label: field.label,
      description: field.description,
      scope: 'session',
      applicationTiming: 'immediate',
      mutable: true,
      fieldKind: 'single_select',
      currentValue: current?.optionId ?? OPENCODE_DEFAULT_OPTION_ID,
      options: [...options.values()].sort(byOptionId),
    } as const;
  });
  return openCodeBuilt({ revision: OPENCODE_CONFIGURATION_CATALOG_REVISION, fields }, parseAgentConfigurationCatalog);
}

function attachVariantEntries(catalog: AgentConfigurationCatalog, effective: OpenCodeEffectiveSettings, display: OpenCodeDisplay): AgentConfigurationCatalog {
  const modelIndex = catalog.fields.findIndex(({ key }) => key === OPENCODE_MODEL_CONFIGURATION_KEY);
  const field = catalog.fields[modelIndex];
  if (field?.fieldKind !== 'single_select') return catalog;

  const sentinel = defaultOption(OPENCODE_VARIANT_CONFIGURATION_KEY, undefined, display);
  const settled = new Map<string, ReturnType<typeof openCodeSettleDraft<AgentConfigurationDependentOptions>>>();
  for (const { optionId } of field.options) {
    const variants = optionId === OPENCODE_DEFAULT_OPTION_ID ? undefined : openCodeVariantMenu(openCodeListedModel(effective, optionId));
    if (!variants) continue;
    // Fitted positions are indexed in the canonical order the attachment uses.
    const options = [sentinel, ...variants.map((variant) => variantOption(variant, display))].sort(byOptionId);
    settled.set(optionId, openCodeSettleDraft<AgentConfigurationDependentOptions>({ fieldKey: OPENCODE_VARIANT_CONFIGURATION_KEY, options }));
  }
  if (!settled.size) return catalog;

  const retained = new Set(field.options.map(({ optionId }) => optionId));
  const attached = attachDependentOptions(catalog, [{
    controllingKey: field.key,
    entries: new Map([...settled].map(([optionId, { value }]) => [optionId, [value]])),
    priority: [field.currentValue, ...preferredModelRefs(effective).filter((ref) => retained.has(ref))],
  }]);
  const fitted = new Map(openCodeFittedOf(catalog));
  const modelField = attached.fields[modelIndex];
  if (modelField?.fieldKind === 'single_select') {
    for (const [index, option] of modelField.options.entries()) {
      if (!option.dependentOptions) continue;
      for (const [path, text] of openCodeMoveFitted(settled.get(option.optionId)?.fitted, '', `fields/${modelIndex}/options/${index}/dependentOptions/0`)) {
        fitted.set(path, text);
      }
    }
  }
  return openCodeHoldFitted(attached, fitted);
}

/** Whether the variant field, as `input` lists it (`held`: the session's model under OpenCode default), offers `optionId`. */
export function openCodeVariantOffered(input: CatalogInput, optionId: string): boolean {
  const field = input.display.publishConfigurationCatalog(buildOpenCodeConfigurationCatalog(input)).fields
    .find(({ key }) => key === OPENCODE_VARIANT_CONFIGURATION_KEY);
  return field?.fieldKind === 'single_select' && field.options.some((option) => option.optionId === optionId);
}

export function applyOpenCodeConfigurationSelection(
  configuration: AgentSessionConfiguration,
  selection: AgentConfigurationSelectionInput,
  display: OpenCodeDisplay,
  effective?: OpenCodeEffectiveSettings,
): AgentSessionConfiguration {
  if (selection.expectedCatalogRevision !== OPENCODE_CONFIGURATION_CATALOG_REVISION
    || selection.expectedFieldRevision !== OPENCODE_CONFIGURATION_FIELD_REVISION
    || selection.value.fieldKind !== 'single_select') {
    throw new Error('OpenCode configuration selection is stale or malformed.');
  }
  const optionId = selection.value.optionId;
  const catalog = display.publishConfigurationCatalog(buildOpenCodeConfigurationCatalog({ display, effective, configuration }));
  const field = catalog.fields.find(({ key }) => key === selection.key);
  // Under OpenCode default for the model a variant's membership is the live session model's (`openCodeVariantOffered`).
  const held = selection.key === OPENCODE_VARIANT_CONFIGURATION_KEY
    && openCodeSelectedValue(openCodeSessionSelections(configuration), OPENCODE_MODEL_CONFIGURATION_KEY) === undefined;
  if (field?.fieldKind !== 'single_select' || (!held && !field.options.some((option) => option.optionId === optionId))) {
    throw new Error('OpenCode configuration selection is not offered.');
  }
  if (configuration.kind !== 'selected') throw new Error('OpenCode requires selectable session configuration.');
  const next = Object.freeze({ key: selection.key, fieldRevision: selection.expectedFieldRevision, value: selection.value });
  return Object.freeze({
    ...configuration,
    selections: Object.freeze([...configuration.selections.filter((entry) => entry.key !== selection.key), next]
      .sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key))),
  });
}
