// ------------------------------------------------------------------------------------------------
//                parameterMenus.ts - Each Cursor model's own parameter menus, read from its native row
// ------------------------------------------------------------------------------------------------

import type {
  AgentConfigurationDependentOptions, AgentConfigurationOptionDescriptor, AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';
import { AgentConfigurationDependentOptionsSchema } from '@agen-ai/agent-protocol/zod';
import type { ProviderDependentOptionsRelation } from '@agen-ai/provider-kit';
import { CURSOR_CONFIGURATION_FIELDS as fields, CURSOR_DEFAULT_OPTION as defaultId } from '../index.js';
import { record, string } from './native.js';

export type CursorModelRow = Readonly<Record<string, unknown>>;

/** A parameter a row names, with the native values that name an option, in Cursor's order. */
export interface CursorRowParameter {
  readonly id: string;
  readonly displayName: unknown;
  readonly values: readonly Readonly<{ value: string; displayName: unknown }>[];
  /** Every native value names a distinct option other than `cursor-default`, and no sibling names this parameter. */
  readonly complete: boolean;
}

/** `known` when `parameters` is an array whose every row names its parameter, so a parameter it lacks is absent. */
export type CursorRowParameters = Readonly<{ known: boolean; parameters: readonly CursorRowParameter[] }>;

export function findCursorModel(models: readonly CursorModelRow[], id: string): CursorModelRow | undefined {
  return models.find((entry) => entry.id === id || (Array.isArray(entry.aliases) && entry.aliases.includes(id)));
}

// ------------------------------------------------------------------------------------------------
//                Native Rows
// ------------------------------------------------------------------------------------------------

/** The row's parameters as Cursor lists them, judged and not yet labelled: reading a row calls no application code. */
export function readCursorParameters(row: CursorModelRow): CursorRowParameters {
  if (!Array.isArray(row.parameters)) return { known: false, parameters: [] };
  const named = row.parameters.map(record).flatMap((parameter) => {
    const id = string(parameter.id);
    return id ? [{ id, parameter }] : [];
  });
  const parameters = named.map(({ id, parameter }) => {
    const listed = Array.isArray(parameter.values) ? parameter.values.map(record) : undefined;
    const values = (listed ?? []).flatMap(({ value, displayName }) => {
      const optionId = string(value);
      return optionId ? [{ value: optionId, displayName }] : [];
    });
    const ids = new Set(values.map(({ value }) => value));
    return {
      id, displayName: parameter.displayName, values,
      complete: values.length === listed?.length && ids.size === values.length && !ids.has(defaultId)
        && named.filter((other) => other.id === id).length === 1,
    };
  });
  return { known: named.length === row.parameters.length, parameters };
}

/** The value the row's one variant marked default gives each parameter it sets exactly once. */
function advertisedDefaults(row: CursorModelRow): ReadonlyMap<string, unknown> {
  const marked = (Array.isArray(row.variants) ? row.variants.map(record) : []).filter(({ isDefault }) => isDefault === true);
  const params = marked.length === 1 && Array.isArray(marked[0]!.params) ? marked[0]!.params.map(record) : [];
  const ids = params.map(({ id }) => string(id));
  return new Map(params.flatMap(({ value }, index) => {
    const id = ids[index];
    return id && ids.indexOf(id) === ids.lastIndexOf(id) ? [[id, value] as const] : [];
  }));
}

// ------------------------------------------------------------------------------------------------
//                Entries
// ------------------------------------------------------------------------------------------------

function parameterEntry(fieldKey: string, parameter: CursorRowParameter | undefined, defaults: ReadonlyMap<string, unknown>,
  sentinel: AgentConfigurationOptionDescriptor, labelled: (parameter: CursorRowParameter) => readonly AgentConfigurationOptionDescriptor[],
  holdsCredential: (text: string) => boolean): AgentConfigurationDependentOptions | undefined {
  if (!parameter) return { fieldKey, options: [sentinel] };
  const options = labelled(parameter);
  if (!parameter.complete || options.some(({ label }) => holdsCredential(label))) return undefined;
  const value = defaults.get(parameter.id);
  const entry = { fieldKey, options: [sentinel, ...options],
    ...(typeof value === 'string' && options.some(({ optionId }) => optionId === value) ? { defaultOptionId: value } : {}) };
  return AgentConfigurationDependentOptionsSchema.safeParse(entry).success ? entry : undefined;
}

/**
 * Menus for each explicit model option whose row is its own: Auto is not, nor a row whose ID an earlier
 * alias claims or another row repeats. A row whose parameter list is unknown has none. Otherwise each
 * published parameter field takes the row's whole menu with the value its default variant sets, only
 * `cursor-default` when the row lacks that parameter, or nothing when the row's menu for it is incomplete
 * or holds an ID the protocol cannot carry. Labels are formatted as the listing reads its rows, so a menu
 * with a label that holds a credential the guard learned since, during the same listing, is left out too.
 */
export function cursorParameterRelation(input: Readonly<{
  models: readonly CursorModelRow[];
  rows: ReadonlyMap<CursorModelRow, CursorRowParameters>;
  modelField: AgentSingleSelectConfigurationField;
  parameterIds: readonly string[];
  sentinel: AgentConfigurationOptionDescriptor;
  /** A parameter's options with the labels the listing gave them. */
  labelled: (parameter: CursorRowParameter) => readonly AgentConfigurationOptionDescriptor[];
  holdsCredential: (text: string) => boolean;
}>): ProviderDependentOptionsRelation {
  const { models, rows, modelField, parameterIds, sentinel, labelled, holdsCredential } = input;
  const auto = findCursorModel(models, 'auto');
  const entries = new Map<string, readonly AgentConfigurationDependentOptions[]>();
  for (const { optionId } of modelField.options) {
    const row = optionId === defaultId || optionId === 'auto' ? undefined : findCursorModel(models, optionId);
    if (row === undefined || row === auto || row.id !== optionId || models.filter(({ id }) => id === optionId).length !== 1) continue;
    const read = rows.get(row);
    if (!read?.known) continue;
    const defaults = advertisedDefaults(row);
    entries.set(optionId, parameterIds.flatMap((id) => {
      const entry = parameterEntry(`${fields.parameterPrefix}${id}`, read.parameters.find((parameter) => parameter.id === id), defaults,
        sentinel, labelled, holdsCredential);
      return entry ? [entry] : [];
    }));
  }
  return { controllingKey: fields.model, entries, priority: [modelField.currentValue] };
}
