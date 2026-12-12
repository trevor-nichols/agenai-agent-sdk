// ------------------------------------------------------------------------------------------------
//                dependentOptions.ts - Whole-entry admission of per-option dependent menus - Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH,
  AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentConfigurationCatalog,
  type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions,
  type AgentConfigurationField,
  type AgentConfigurationSelectOption,
  type AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';

export interface ProviderDependentOptionsRelation {
  readonly controllingKey: string;
  /** Complete entries by controlling option ID. An option without entries is unknown. */
  readonly entries: ReadonlyMap<string, readonly AgentConfigurationDependentOptions[]>;
  /** Controlling option IDs admitted first, in order: the current option, then any retention order the provider keeps. */
  readonly priority: readonly string[];
}

// ------------------------------------------------------------------------------------------------
//                Admission
// ------------------------------------------------------------------------------------------------

/**
 * Attaches complete dependent menus to the controlling fields of a built catalog. Controlling fields are
 * visited in catalog order, their priority options first and then the rest in option order, and each
 * option's entries by `fieldKey`. An entry is admitted whole while it fits the per-entry and per-catalog
 * bounds, and is otherwise omitted, never truncated: an omitted menu reads as unknown, a truncated one
 * would misstate what the field offers. The current option's entry is also omitted when the final
 * dependent field does not offer every option it lists. Entries for options the field does not offer
 * are ignored.
 */
export function attachDependentOptions(
  catalog: AgentConfigurationCatalog,
  relations: readonly ProviderDependentOptionsRelation[],
): AgentConfigurationCatalog {
  const fieldsByKey = new Map(catalog.fields.map((field) => [field.key, field]));
  const relationsByKey = new Map(relations.map((relation) => [relation.controllingKey, relation]));
  if (relationsByKey.size !== relations.length) {
    throw new Error('Each controlling field takes one dependent options relation.');
  }
  for (const key of relationsByKey.keys()) {
    if (fieldsByKey.get(key)?.fieldKind !== 'single_select') {
      throw new Error(`Dependent options need a single-select controlling field: ${key}.`);
    }
  }

  let remaining = AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH - preservedDescriptors(catalog.fields, relationsByKey);
  const fields = catalog.fields.map((field): AgentConfigurationField => {
    const relation = relationsByKey.get(field.key);
    if (relation === undefined || field.fieldKind !== 'single_select') return field;
    const admitted = new Map<string, AgentConfigurationDependentOptions[]>();
    for (const optionId of visitingOrder(field, relation.priority)) {
      const kept: AgentConfigurationDependentOptions[] = [];
      for (const entry of canonicalEntries(relation.entries.get(optionId) ?? [])) {
        const size = entry.options.length;
        if (size > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH || size > remaining) continue;
        remaining -= size;
        kept.push(entry);
      }
      admitted.set(optionId, kept);
    }
    const current = admitted.get(field.currentValue);
    if (current !== undefined) {
      admitted.set(field.currentValue, current.filter((entry) => offersEntry(fieldsByKey.get(entry.fieldKey), entry)));
    }
    return { ...field, options: field.options.map((option) => withEntries(option, admitted.get(option.optionId) ?? [])) };
  });
  return parseAgentConfigurationCatalog({ ...catalog, fields });
}

// ------------------------------------------------------------------------------------------------
//                Helpers
// ------------------------------------------------------------------------------------------------

/** Entries on fields without a relation are kept, so they take their share of the catalog budget first. */
function preservedDescriptors(
  fields: readonly AgentConfigurationField[],
  relationsByKey: ReadonlyMap<string, ProviderDependentOptionsRelation>,
): number {
  return fields.reduce((total, field) => field.fieldKind !== 'single_select' || relationsByKey.has(field.key)
    ? total
    : total + field.options.reduce((sum, option) =>
      sum + (option.dependentOptions ?? []).reduce((count, { options }) => count + options.length, 0), 0), 0);
}

function visitingOrder(field: AgentSingleSelectConfigurationField, priority: readonly string[]): ReadonlySet<string> {
  const offered = field.options.map(({ optionId }) => optionId);
  const offeredIds = new Set(offered);
  return new Set([...priority.filter((optionId) => offeredIds.has(optionId)), ...offered]);
}

function canonicalEntries(entries: readonly AgentConfigurationDependentOptions[]): AgentConfigurationDependentOptions[] {
  return entries
    .map((entry) => ({
      ...entry,
      options: [...entry.options].sort((left, right) => compareStringsByUnicodeCodePoint(left.optionId, right.optionId)),
    }))
    .sort((left, right) => compareStringsByUnicodeCodePoint(left.fieldKey, right.fieldKey));
}

/** A reference to a field that is missing or not single-select is left for the catalog parse to refuse. */
function offersEntry(target: AgentConfigurationField | undefined, entry: AgentConfigurationDependentOptions): boolean {
  if (target?.fieldKind !== 'single_select') return true;
  const offered = new Set(target.options.map(({ optionId }) => optionId));
  return entry.options.every(({ optionId }) => offered.has(optionId));
}

function withEntries(
  option: AgentConfigurationSelectOption,
  entries: readonly AgentConfigurationDependentOptions[],
): AgentConfigurationSelectOption {
  const { dependentOptions: _dependentOptions, ...descriptor } = option;
  return entries.length === 0 ? descriptor : { ...descriptor, dependentOptions: entries };
}
