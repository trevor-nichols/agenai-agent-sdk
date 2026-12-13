// ------------------------------------------------------------------------------------------------
//                dependentOptions.ts - Catalog builders for dependent option admission and publication
// ------------------------------------------------------------------------------------------------

import {
  compareStringsByUnicodeCodePoint,
  parseAgentConfigurationCatalog,
  type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions,
  type AgentConfigurationField,
  type AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';

export const FIELD_BASE = {
  revision: 1,
  scope: 'session',
  applicationTiming: 'next_session',
  mutable: true,
} as const;

/** Canonically ordered IDs: `e-000`, `e-001`, ... */
export function ids(prefix: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(3, '0')}`);
}

export function selectField(
  key: string,
  currentValue: string,
  optionIds: readonly string[],
): AgentSingleSelectConfigurationField {
  return {
    ...FIELD_BASE,
    key,
    label: key,
    fieldKind: 'single_select',
    currentValue,
    options: [...optionIds].sort(compareStringsByUnicodeCodePoint).map((optionId) => ({ optionId, label: optionId })),
  };
}

export function catalog(...fields: readonly AgentConfigurationField[]): AgentConfigurationCatalog {
  return parseAgentConfigurationCatalog({
    revision: 1,
    fields: [...fields].sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key)),
  });
}

export function entry(fieldKey: string, optionIds: readonly string[]): AgentConfigurationDependentOptions {
  return { fieldKey, options: optionIds.map((optionId) => ({ optionId, label: optionId })) };
}

export function singleSelect(result: AgentConfigurationCatalog, key: string): AgentSingleSelectConfigurationField {
  const field = result.fields.find((candidate) => candidate.key === key);
  if (field?.fieldKind !== 'single_select') throw new Error(`Expected a single-select field: ${key}.`);
  return field;
}

/** Each controlling option that carries entries, with the field keys of its entries in order. */
export function admitted(result: AgentConfigurationCatalog, key: string): Record<string, string[]> {
  return Object.fromEntries(singleSelect(result, key).options.flatMap((option) =>
    option.dependentOptions === undefined ? [] : [[option.optionId, option.dependentOptions.map(({ fieldKey }) => fieldKey)]]));
}

export function descriptorCount(result: AgentConfigurationCatalog): number {
  return result.fields.reduce((total, field) => field.fieldKind !== 'single_select' ? total : total
    + field.options.reduce((sum, option) =>
      sum + (option.dependentOptions ?? []).reduce((count, { options }) => count + options.length, 0), 0), 0);
}
