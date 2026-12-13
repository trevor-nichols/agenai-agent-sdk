// ------------------------------------------------------------------------------------------------
//                fakeCatalogs.ts - Fake provider configuration catalog and usage observation - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_TOKEN_USAGE_COUNTERS,
  type AgentConfigurationCatalog,
  type AgentConfigurationSelectOption,
  type AgentSessionConfiguration,
  type AgentTurnId,
} from "@agen-ai/agent-protocol";

export const FAKE_USAGE_VIEW = Object.freeze({
  viewId: "fake-turn-usage",
  authority: "authoritative",
  accounting: "delta",
  population: { descendants: "excluded", auxiliary: "excluded" },
  countBasis: { modelCalls: "unsupported", turns: "unsupported" },
});

export function fakeUsageObservation(turnId: AgentTurnId) {
  const reported: Readonly<Record<string, number>> = { inputTokens: 12, outputTokens: 4 };
  return {
    observationId: `fake-usage:${turnId}`,
    view: FAKE_USAGE_VIEW,
    scope: { scopeId: `fake-turn:${turnId}`, kind: "turn", turnId },
    measurement: {
      kind: "delta",
      coverage: { kind: "complete" },
      counters: Object.fromEntries(AGENT_TOKEN_USAGE_COUNTERS.map((name) => [name, reported[name] === undefined
        ? { kind: "unavailable", reasons: ["unsupported"] }
        : { kind: "exact", value: reported[name] }])),
      attribution: { kind: "model", model: { modelProvider: "fake", modelId: "fake-model" } },
    },
    finality: "final",
  };
}

export function fakeConfigurationCatalog(): AgentConfigurationCatalog {
  return {
    revision: 1,
    fields: [{
      key: "model",
      revision: 1,
      label: "Model",
      scope: "session",
      applicationTiming: "next_session",
      mutable: true,
      fieldKind: "single_select",
      currentValue: "fake-model",
      options: [
        { optionId: "fake-model", label: "Fake model" },
        { optionId: "fake-model-2", label: "Fake model 2" },
      ],
    }],
  };
}

function selectedOption(configuration: AgentSessionConfiguration | undefined, key: string): string {
  const value = configuration?.kind === "selected"
    ? configuration.selections.find((selection) => selection.key === key)?.value
    : undefined;
  return value?.fieldKind === "single_select" ? value.optionId : "fake-default";
}

export function fakeDependentConfigurationCatalog(configuration?: AgentSessionConfiguration): AgentConfigurationCatalog {
  const model = selectedOption(configuration, "model");
  const effort = selectedOption(configuration, "reasoning_effort");
  const harnessDefault = { optionId: "fake-default", label: "Harness default" };
  const high = { optionId: "high", label: "High" };
  const low = { optionId: "low", label: "Low" };
  const defaultEfforts = [harnessDefault, low];
  const allEfforts = [harnessDefault, high, low];
  const models: readonly AgentConfigurationSelectOption[] = [
    harnessDefault,
    { optionId: "fake-model", label: "Fake model", dependentOptions: [{ fieldKey: "reasoning_effort", options: defaultEfforts }] },
    { optionId: "fake-model-2", label: "Fake model 2", dependentOptions: [{ fieldKey: "reasoning_effort", options: allEfforts }] },
  ];
  const menu = models.find((option) => option.optionId === model)?.dependentOptions?.[0]?.options ?? defaultEfforts;
  return {
    revision: 1,
    fields: [{
      key: "model",
      revision: 1,
      label: "Model",
      scope: "session",
      applicationTiming: "next_session",
      mutable: true,
      fieldKind: "single_select",
      currentValue: model,
      options: models,
    }, {
      key: "reasoning_effort",
      revision: 1,
      label: "Reasoning effort",
      scope: "session",
      applicationTiming: "next_session",
      mutable: true,
      fieldKind: "single_select",
      currentValue: effort,
      options: allEfforts.filter((option) => option.optionId === effort
        || menu.some((entry) => entry.optionId === option.optionId)),
    }],
  };
}
