// ------------------------------------------------------------------------------------------------
//                configurationOptions.ts - Native options and default labels for the Codex configuration catalog
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_ID_MAX_LENGTH,
  type AgentConfigurationDependentOptions,
  type AgentConfigurationOptionDescriptor,
} from '@agen-ai/agent-protocol';

import {
  codexConfiguredDefaultLabel,
  codexDefaultModel,
  codexListedModel,
  codexListedOptionWording,
  codexOptionDefaultLabel,
  type CodexConfigurationKey,
  type CodexEffectiveSettings,
  type CodexModel,
  type CodexReasoningEffort,
} from './effectiveSettings.js';
import {
  CODEX_NATIVE_PERMISSION_FIELDS,
  CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY,
} from './permissionProfile.js';

export const CODEX_MODEL_CONFIGURATION_KEY = 'model';
export const CODEX_REASONING_EFFORT_CONFIGURATION_KEY = 'reasoning_effort';
/** Leaves a setting to Codex: the member's Codex configuration, or the value Codex resolves itself. */
export const CODEX_DEFAULT_OPTION_ID = 'codex-default';

export type CodexOption = AgentConfigurationOptionDescriptor;

export function permissionOptions(key: CodexConfigurationKey): readonly CodexOption[] | undefined {
  return CODEX_NATIVE_PERMISSION_FIELDS.find((field) => field.key === key)?.options;
}

// ------------------------------------------------------------------------------------------------
//                Options
// ------------------------------------------------------------------------------------------------

export function ownValueLabel(
  key: CodexConfigurationKey,
  effective: CodexEffectiveSettings | undefined,
  modelInEffect: CodexModel | undefined,
): Readonly<{ label: string; configured: boolean }> | undefined {
  const configured = effective?.configured[key];
  if (effective && configured !== undefined) {
    const model = key === CODEX_MODEL_CONFIGURATION_KEY && typeof configured === 'string' ? codexListedModel(effective, configured) : undefined;
    const label = typeof configured !== 'string' ? 'granular'
      : permissionOptions(key)?.find((option) => option.optionId === configured)?.label
        ?? (model && codexOptionDefaultLabel(model))
        ?? codexConfiguredDefaultLabel(effective, key);
    return label === undefined ? undefined : { label, configured: true };
  }
  if (key === CODEX_MODEL_CONFIGURATION_KEY) {
    const model = codexDefaultModel(effective);
    return model && { label: codexOptionDefaultLabel(model), configured: false };
  }
  if (key === CODEX_REASONING_EFFORT_CONFIGURATION_KEY) {
    const effort = modelInEffect?.defaultReasoningEffort;
    return effort === undefined ? undefined : { label: codexOptionDefaultLabel(effort), configured: false };
  }
  return undefined;
}

export function codexDefaultOption(key: CodexConfigurationKey, own: ReturnType<typeof ownValueLabel>): CodexOption {
  if (!own) {
    return {
      optionId: CODEX_DEFAULT_OPTION_ID,
      label: 'Codex default',
      description: permissionOptions(key)
        ? 'Codex resolves this setting itself, for example from project trust.'
        : "Codex chooses this setting from the user's Codex configuration or its own defaults.",
    };
  }
  return {
    optionId: CODEX_DEFAULT_OPTION_ID,
    label: `Codex default (${own.label})`,
    description: own.configured
      ? "Uses the user's own Codex configuration for this setting."
      : "Uses Codex's own default for this setting.",
  };
}

export function listedOptions(
  key: CodexConfigurationKey,
  effective: CodexEffectiveSettings | undefined,
  modelInEffect: CodexModel | undefined,
): readonly CodexOption[] {
  const native = permissionOptions(key);
  if (native) return native;
  if (key === CODEX_PERMISSION_PROFILE_CONFIGURATION_KEY) {
    const profiles = effective?.permissionProfiles;
    return (Array.isArray(profiles) ? profiles : []).map((profile) => ({
      optionId: profile.id, ...codexListedOptionWording(profile),
    }));
  }
  if (key === CODEX_MODEL_CONFIGURATION_KEY) {
    return (effective?.models ?? []).map((model) => ({
      optionId: model.model, ...codexListedOptionWording(model),
    }));
  }
  return (modelInEffect?.reasoningEfforts ?? []).map(effortOption);
}

function effortOption(option: CodexReasoningEffort): CodexOption {
  return { optionId: option.effort, ...codexListedOptionWording(option) };
}

export function codexReasoningEffortEntry(effective: CodexEffectiveSettings, model: CodexModel): AgentConfigurationDependentOptions | undefined {
  const { reasoningEfforts, defaultReasoningEffort } = model;
  // Parsed IDs already satisfy the protocol's character rules. Its length limit counts UTF-16 units.
  if (!model.reasoningEffortsComplete || reasoningEfforts.some(({ effort }) =>
    effort === CODEX_DEFAULT_OPTION_ID || effort.length > AGENT_PROTOCOL_ID_MAX_LENGTH)) return undefined;
  const key = CODEX_REASONING_EFFORT_CONFIGURATION_KEY;
  const defaultOptionId = defaultReasoningEffort?.effort;
  return {
    fieldKey: key,
    options: [codexDefaultOption(key, ownValueLabel(key, effective, model)), ...reasoningEfforts.map(effortOption)],
    ...(defaultOptionId !== undefined && reasoningEfforts.some(({ effort }) => effort === defaultOptionId) ? { defaultOptionId } : {}),
  };
}
