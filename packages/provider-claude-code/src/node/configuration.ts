// ------------------------------------------------------------------------------------------------
//                configuration.ts - Claude Code's own settings as a configuration catalog (D24, D7)
// ------------------------------------------------------------------------------------------------
// Each field offers `claude-default`, which sends nothing at start and keeps the user's own Claude
// Code configuration. Models and efforts come from Claude's model list; permission modes from the
// installed `--help` choices. `auto` is offered only when the model in effect supports it, and
// `bypassPermissions` only when the process is not root (Claude refuses it as root). Every native text
// passes through displayText; every option id is the provider's alias of the raw native value, and
// selections map back to that raw value, which every decision compares. Each model whose row reports
// its whole effort menu also carries that menu as its own `effort` options.

import {
  AGENT_CONFIGURATION_LABEL_MAX_LENGTH, parseAgentConfigurationCatalog, type AgentConfigurationCatalog, type AgentConfigurationDependentOptions,
  type AgentConfigurationSelectionInput, type AgentConfigurationSelectOption, type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';
import { AgentConfigurationValueSchema } from '@agen-ai/agent-protocol/zod';
import { attachDependentOptions, createProviderSelectField } from '@agen-ai/provider-kit';

import { CLAUDE_CODE_CONFIGURATION_FIELDS, CLAUDE_CODE_DEFAULT_OPTION_ID } from '../index.js';
import {
  claudeCodePublication, claudeCodePublished, claudeCodePublishedField, currentClaudeCodeCredentialGuard, type ClaudeCodeDraft,
} from './credentials.js';
import { displayText } from './displayText.js';
import { claudeCodeJoinFitted, claudeCodeProviderFitted, type ClaudeCodeFitted } from './fit.js';
import { claudeCodeAppliedMode } from './permissionModes.js';
import { nativeRecord, nativeString, nativeStrings, type NativeRecord } from './sdk/contracts.js';

export interface ClaudeCodeSelections {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export interface ClaudeCodeCatalogSources {
  readonly models: readonly NativeRecord[];
  readonly permissionModes: readonly string[];
  readonly effective: Readonly<{ model?: string; permissionMode?: string; effort?: string | null }>;
  readonly selections: ClaudeCodeSelections;
  readonly root: boolean;
  readonly revision: number;
}

type FieldKey = (typeof CLAUDE_CODE_CONFIGURATION_FIELDS)[keyof typeof CLAUDE_CODE_CONFIGURATION_FIELDS];

const FIELD = CLAUDE_CODE_CONFIGURATION_FIELDS;
const SELECTION_KEYS = { [FIELD.model]: 'model', [FIELD.effort]: 'effort', [FIELD.permissionMode]: 'permissionMode' } as const;
/** The fixed, content-free label an option takes in place of its own, by field. */
const FALLBACK = { [FIELD.model]: 'Claude model', [FIELD.effort]: 'Effort level', [FIELD.permissionMode]: 'Permission mode' } as const;
const DEFAULT_LABEL = 'Claude Code default';

/** The model row standing for `value` in either form Claude accepts and reports: the row's own value, or the model id it resolves to. */
function modelRow(models: readonly NativeRecord[], value: string | undefined): NativeRecord | undefined {
  if (value === undefined) return undefined;
  return models.find((model) => model.value === value) ?? models.find((model) => model.resolvedModel === value);
}

/** The member's selection, else the model Claude reports it runs, else Claude's own default row. */
function modelInEffect(sources: Pick<ClaudeCodeCatalogSources, 'models' | 'selections' | 'effective'>): NativeRecord | undefined {
  return modelRow(sources.models, sources.selections.model) ?? modelRow(sources.models, sources.effective.model)
    ?? sources.models.find((model) => model.value === 'default');
}

/** The raw native values each field offers. */
export function claudeCodeNativeOptions(sources: Omit<ClaudeCodeCatalogSources, 'revision'>): Readonly<Record<FieldKey, readonly string[]>> {
  const inEffect = modelInEffect(sources);
  const modes = sources.permissionModes.filter((mode) =>
    (mode !== 'auto' || inEffect?.supportsAutoMode !== false) && (mode !== 'bypassPermissions' || !sources.root));
  const unique = (values: readonly (string | undefined)[]) =>
    [...new Set(values.filter((value): value is string => typeof value === 'string' && value !== CLAUDE_CODE_DEFAULT_OPTION_ID))];
  // Claude reports the mode it applies; a choice it applies as that mode (`manual` for `default`) already offers it.
  const effective = sources.effective.permissionMode;
  const listed = effective !== undefined && modes.some((mode) => claudeCodeAppliedMode(mode) === effective);
  return {
    [FIELD.model]: unique([...sources.models.map((model) => nativeString(model.value)), sources.selections.model]),
    [FIELD.effort]: unique([...nativeStrings(inEffect?.supportedEffortLevels), sources.selections.effort]),
    [FIELD.permissionMode]: unique([...modes, listed ? undefined : effective, sources.selections.permissionMode]),
  };
}

/** The raw native value an option id names among `candidates`; `claude-default` names itself. */
export function claudeCodeNativeOption(optionId: string, candidates: readonly string[]): string | undefined {
  if (optionId === CLAUDE_CODE_DEFAULT_OPTION_ID) return optionId;
  return candidates.find((native) => native === optionId);
}

/** A catalog option id is Claude's own value, verbatim (a machine identifier). */
function option(native: string, label: ClaudeCodeFitted | undefined, fallback: string, description?: ClaudeCodeFitted):
  ClaudeCodeDraft<AgentConfigurationSelectOption> {
  return { optionId: native, label: label ?? displayText(native, 'configuration.label') ?? claudeCodeProviderFitted(fallback),
    ...(description ? { description } : {}) };
}

type SelectFieldInput = Parameters<typeof createProviderSelectField>[0];
type FieldDraft = Omit<ClaudeCodeDraft<SelectFieldInput>, 'key'> & Readonly<{ key: FieldKey }>;
type DraftOption = ClaudeCodeDraft<AgentConfigurationSelectOption>;
type DraftEntries = ClaudeCodeDraft<readonly AgentConfigurationDependentOptions[]>;

const offerableId = (value: unknown) => AgentConfigurationValueSchema.safeParse({ fieldKind: 'single_select', optionId: value }).success;

/**
 * A row's whole effort menu, read before any normalization: an explicit `supportsEffort: false` with no levels offers none, and
 * `true` with levels that are all distinct protocol ids other than `claude-default` offers those. Anything else is unknown, a row
 * with neither property included: Claude Code 2.1.328 reports a model without effort that way, and the evidence covers one release.
 */
function effortMenu(row: NativeRecord): readonly string[] | undefined {
  const levels = row.supportedEffortLevels;
  if (row.supportsEffort === false) return levels === undefined || (Array.isArray(levels) && levels.length === 0) ? [] : undefined;
  if (row.supportsEffort !== true || !Array.isArray(levels) || new Set(levels).size !== levels.length) return undefined;
  return levels.every((level) => level !== CLAUDE_CODE_DEFAULT_OPTION_ID && offerableId(level)) ? levels as readonly string[] : undefined;
}

/**
 * Each model's own effort menu, under the value of the one row that reports it: `claude-default`, which runs no particular model,
 * and a value two rows share carry none. The menu's `claude-default` has no effective suffix: that names the session's effort.
 */
function effortEntries(models: readonly NativeRecord[], level: (native: string) => DraftOption): Map<string, DraftEntries> {
  const values = models.map((model) => nativeString(model.value));
  const sentinel = { optionId: CLAUDE_CODE_DEFAULT_OPTION_ID, label: claudeCodeProviderFitted(DEFAULT_LABEL) };
  const entries = new Map<string, DraftEntries>();
  models.forEach((model, index) => {
    const value = values[index];
    const menu = effortMenu(model);
    if (value === undefined || value === CLAUDE_CODE_DEFAULT_OPTION_ID || menu === undefined
      || values.indexOf(value) !== values.lastIndexOf(value)) return;
    entries.set(value, [{ fieldKey: FIELD.effort, options: [sentinel, ...menu.map(level)] }]);
  });
  return entries;
}

export function claudeCodeConfigurationCatalog(sources: ClaudeCodeCatalogSources): AgentConfigurationCatalog {
  const common = { revision: sources.revision, scope: 'session', applicationTiming: 'immediate', mutable: true } as const;
  const natives = claudeCodeNativeOptions(sources);
  const described = new Map(sources.models.map((model) => [nativeString(model.value), model]));
  // One draft per level, so a level reads the same in the effort field and in every model's menu.
  const levels = new Map<string, DraftOption>();
  const level = (native: string) => levels.get(native) ?? levels.set(native, option(native, undefined, FALLBACK[FIELD.effort])).get(native)!;
  const fields = [
    { key: FIELD.model, label: claudeCodeProviderFitted('Model'), effective: sources.effective.model,
      options: natives[FIELD.model].map((value) => {
        const model = described.get(value);
        return option(value, displayText(nativeString(model?.displayName), 'configuration.label'), FALLBACK[FIELD.model],
          displayText(nativeString(model?.description), 'configuration.description'));
      }) },
    { key: FIELD.effort, label: claudeCodeProviderFitted('Effort'), effective: sources.effective.effort ?? undefined,
      options: natives[FIELD.effort].map(level) },
    { key: FIELD.permissionMode, label: claudeCodeProviderFitted('Permission mode'), effective: sources.effective.permissionMode,
      options: natives[FIELD.permissionMode].map((mode) => option(mode, undefined, FALLBACK[FIELD.permissionMode])) },
  ].map((field): FieldDraft => {
    const selected = sources.selections[SELECTION_KEYS[field.key]];
    const effectiveLabel = displayText(field.effective, 'configuration.label');
    // The kit's `label (effective)` form, composed through the fitter: the kit itself would compose raw text.
    const shown = effectiveLabel ? claudeCodeJoinFitted(`${DEFAULT_LABEL} (`, effectiveLabel, ')') : undefined;
    const label = shown && shown.text.length <= AGENT_CONFIGURATION_LABEL_MAX_LENGTH ? shown : claudeCodeProviderFitted(DEFAULT_LABEL);
    return {
      ...common, key: field.key, label: field.label, options: field.options,
      harnessDefault: { optionId: CLAUDE_CODE_DEFAULT_OPTION_ID, label },
      ...(selected ? { currentValue: selected } : {}),
    };
  });
  const entries = effortEntries(sources.models, level);
  // Every selected value is among the options, so the kit never shows a raw option id as a label. Menus are converted and attached
  // inside the build, so the attached copy is the object marked and a rebuild converts them again. A display policy's wording is
  // guarded when the policy runs, and a rebuild keeps text within its published length, so text holding a credential the guard
  // learned since, or that such a credential left blank, is never published: a flat option's label gives way to its field's fixed
  // label and such a description is left out, the harness default takes its own name, and a menu is left out whole, as unknown.
  return claudeCodePublished(() => {
    const guard = currentClaudeCodeCredentialGuard();
    const unusable = (text: string | undefined) => text !== undefined
      && (text.trim() === '' || (guard !== undefined && guard.redactChunk(text) !== text));
    const fixed = (label: string) => claudeCodePublishedField(claudeCodeProviderFitted(label), 'label');
    const built = fields.map((draft) => {
      const field = claudeCodePublication<SelectFieldInput>(draft);
      const options = field.options.map(({ label, description, ...option }) => ({ ...option,
        label: unusable(label) ? fixed(FALLBACK[draft.key]) : label, ...(description === undefined || unusable(description) ? {} : { description }) }));
      const harnessDefault = unusable(field.harnessDefault.label) ? { ...field.harnessDefault, label: fixed(DEFAULT_LABEL) } : field.harnessDefault;
      return createProviderSelectField({ ...field, options, harnessDefault });
    });
    const ordered = [...built].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    const published = new Map([...entries].flatMap(([model, menus]) => {
      const menu = claudeCodePublication<readonly AgentConfigurationDependentOptions[]>(menus);
      return menu.some(({ options }) => options.some(({ label, description }) => unusable(label) || unusable(description)))
        ? [] : [[model, menu] as const];
    }));
    return attachDependentOptions(parseAgentConfigurationCatalog({ revision: sources.revision, fields: ordered }), [{
      controllingKey: FIELD.model, entries: published, priority: sources.selections.model === undefined ? [] : [sources.selections.model] }]);
  });
}

/** Selections an opening carries; `claude-default` is the same as no selection. Option ids must already be native. */
export function claudeCodeOpeningSelections(configuration: AgentSessionConfiguration): ClaudeCodeSelections {
  const selections: ClaudeCodeSelections = {};
  if (configuration.kind !== 'selected') return selections;
  for (const selection of configuration.selections) {
    if (selection.value.fieldKind !== 'single_select' || selection.value.optionId === CLAUDE_CODE_DEFAULT_OPTION_ID) continue;
    if (selection.key === FIELD.model) selections.model = selection.value.optionId;
    if (selection.key === FIELD.effort) selections.effort = selection.value.optionId;
    if (selection.key === FIELD.permissionMode) selections.permissionMode = selection.value.optionId;
  }
  return selections;
}

/** The opening's configuration with every option id mapped back to the raw native value it aliases. */
export function claudeCodeNativeConfiguration(configuration: AgentSessionConfiguration,
  natives: Readonly<Record<string, readonly string[]>>): AgentSessionConfiguration {
  if (configuration.kind !== 'selected') return configuration;
  return { ...configuration, selections: configuration.selections.map((selection) => {
    if (selection.value.fieldKind !== 'single_select') return selection;
    const native = claudeCodeNativeOption(selection.value.optionId, natives[selection.key] ?? []);
    return native === undefined ? selection : { ...selection, value: { ...selection.value, optionId: native } };
  }) };
}

export function claudeCodeSelectedOption(selection: AgentConfigurationSelectionInput): string | undefined {
  return selection.value.fieldKind === 'single_select' ? selection.value.optionId : undefined;
}

export function claudeCodeModelList(value: unknown): readonly NativeRecord[] {
  return Array.isArray(value) ? value.map(nativeRecord).filter((model) => typeof model.value === 'string') : [];
}
