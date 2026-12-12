// ------------------------------------------------------------------------------------------------
//                selectField.ts - Generalizes providerAdapters/{codex,grokBuild,opencode}/configurationCatalog.ts
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_LABEL_MAX_LENGTH,
  AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  parseAgentConfigurationCatalog,
  type AgentConfigurationSelectOption,
  type AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';

export const HARNESS_DEFAULT_OPTION_ID = 'harness-default';

export interface CreateProviderSelectFieldInput
  extends Omit<AgentSingleSelectConfigurationField, 'fieldKind' | 'currentValue' | 'options'> {
  readonly harnessDefault: Readonly<{ optionId?: string; label: string; effectiveLabel?: string }>;
  readonly options: readonly AgentConfigurationSelectOption[];
  readonly currentValue?: string;
}

export function createProviderSelectField(input: CreateProviderSelectFieldInput): AgentSingleSelectConfigurationField {
  const { harnessDefault, options, currentValue, ...field } = input;
  const defaultId = harnessDefault.optionId ?? HARNESS_DEFAULT_OPTION_ID;
  const effectiveLabel = harnessDefault.effectiveLabel
    ? `${harnessDefault.label} (${harnessDefault.effectiveLabel})`
    : harnessDefault.label;
  const defaultOption = {
    optionId: defaultId,
    label: effectiveLabel.length > AGENT_CONFIGURATION_LABEL_MAX_LENGTH ? harnessDefault.label : effectiveLabel,
  };
  const selected = currentValue ?? defaultId;
  const admitted = new Map([[defaultId, defaultOption]]);
  if (selected !== defaultId) {
    admitted.set(selected, options.find(({ optionId }) => optionId === selected)
      ?? { optionId: selected, label: selected.length <= AGENT_CONFIGURATION_LABEL_MAX_LENGTH ? selected : 'Current selection' });
  }
  for (const option of options) {
    if (admitted.size === AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) break;
    if (!admitted.has(option.optionId)) admitted.set(option.optionId, option);
  }
  const sorted = [...admitted.values()].sort((left, right) =>
    compareStringsByUnicodeCodePoint(left.optionId, right.optionId));
  const catalog = parseAgentConfigurationCatalog({
    revision: field.revision,
    fields: [{ ...field, fieldKind: 'single_select', currentValue: selected, options: sorted }],
  });
  const parsed = catalog.fields[0];
  if (parsed?.fieldKind !== 'single_select') throw new Error('Expected a single-select field.');
  return parsed;
}
