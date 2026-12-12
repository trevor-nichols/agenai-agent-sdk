// ------------------------------------------------------------------------------------------------
//                dependentOptionsConformance.ts - Listed dependent option coverage - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { AgentConfigurationCatalog } from "@agen-ai/agent-protocol";

/** Returns the first missing dependent option's diagnostic, or undefined when the catalog offers every required option. */
export function findConfigurationDependentOptionsIssue(catalog: AgentConfigurationCatalog): string | undefined {
  for (const field of catalog.fields) {
    if (field.fieldKind !== "single_select") continue;
    const current = field.options.find((option) => option.optionId === field.currentValue);
    for (const entry of current?.dependentOptions ?? []) {
      const dependent = catalog.fields.find((candidate) => candidate.key === entry.fieldKey);
      const offered = new Set(dependent?.fieldKind === "single_select"
        ? dependent.options.map((option) => option.optionId)
        : []);
      const missing = entry.options.find((option) => !offered.has(option.optionId));
      if (missing !== undefined) {
        return `Configuration field "${entry.fieldKey}" is missing option "${missing.optionId}" required by "${field.key}" option "${field.currentValue}".`;
      }
    }
  }
  return undefined;
}
