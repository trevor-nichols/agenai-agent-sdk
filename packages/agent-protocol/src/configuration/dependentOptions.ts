// ------------------------------------------------------------------------------------------------
//                dependentOptions.ts - Controlling-option lookups for configuration checks
// ------------------------------------------------------------------------------------------------

import type {
  AgentConfigurationCatalog,
  AgentConfigurationDependentOptions,
  AgentSingleSelectConfigurationField,
} from './types.js';

/** Each dependent field's controlling field, by the dependent field's key, in a parsed catalog. */
export function controllingFieldsByKey(
  catalog: AgentConfigurationCatalog,
): ReadonlyMap<string, AgentSingleSelectConfigurationField> {
  const controllers = new Map<string, AgentSingleSelectConfigurationField>();
  for (const field of catalog.fields) {
    if (field.fieldKind !== 'single_select') continue;
    for (const option of field.options) {
      for (const entry of option.dependentOptions ?? []) {
        controllers.set(entry.fieldKey, field);
      }
    }
  }
  return controllers;
}

/** The menu `fieldKey` offers while `controller` holds `optionId`, when that option carries one. */
export function dependentOptionsFor(
  controller: AgentSingleSelectConfigurationField,
  optionId: string,
  fieldKey: string,
): AgentConfigurationDependentOptions | undefined {
  return controller.options
    .find((option) => option.optionId === optionId)
    ?.dependentOptions
    ?.find((entry) => entry.fieldKey === fieldKey);
}

export function offersOption(
  options: readonly { readonly optionId: string }[],
  optionId: string,
): boolean {
  return options.some((option) => option.optionId === optionId);
}
