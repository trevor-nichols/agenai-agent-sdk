// ------------------------------------------------------------------------------------------------
//                grokBuildReasoningEfforts.ts - Recorded Grok model menus, openings and per-model effort entries
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import {
  parseAgentConfigurationRevisionId, type AgentConfigurationCatalog, type AgentConfigurationDependentOptions,
  type AgentSessionConfiguration, type AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';
import { GROK_BUILD_RECORDED_INITIALIZE, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';
import type { GrokBuildAdapterHarness } from './grokBuildAdapterTestHarness.js';

export type GrokBuildRow = Record<string, GrokBuildJson>;

// ------------------------------------------------------------------------------------------------
//                Recorded Rows
// ------------------------------------------------------------------------------------------------

/** The recorded 1.0.88 initialize model rows, a fresh copy on each call. */
export function recordedModelRows(): GrokBuildRow[] {
  const { initialize } = GROK_BUILD_RECORDED_INITIALIZE();
  return (initialize as { _meta: { modelState: { availableModels: GrokBuildRow[] } } })._meta.modelState.availableModels;
}

export function recordedModelRow(modelId: string): GrokBuildRow {
  const row = recordedModelRows().find((candidate) => candidate.modelId === modelId);
  assert.ok(row, `No recorded row for ${modelId}.`);
  return row;
}

/** A recorded row's effort menu, a fresh copy on each call. */
export function recordedEffortRows(modelId: string): GrokBuildRow[] {
  return (recordedModelRow(modelId)._meta as { reasoningEfforts: GrokBuildRow[] }).reasoningEfforts;
}

export function effortRow(value: string, label: string, extra: GrokBuildRow = {}): GrokBuildRow {
  return { id: value, value, label, description: `${label} reasoning.`, default: false, ...extra };
}

/** Replaces initialize's model state on every launch: the probe's and each session's. */
export function initializeWith(modelState: GrokBuildJson) {
  return (advertised: Record<string, GrokBuildJson>): GrokBuildJson => ({
    ...advertised, _meta: { ...(advertised._meta as GrokBuildRow), modelState },
  });
}

// ------------------------------------------------------------------------------------------------
//                Catalogs and Openings
// ------------------------------------------------------------------------------------------------

export async function instanceCatalog(harness: GrokBuildAdapterHarness): Promise<AgentConfigurationCatalog> {
  const configuration = (await harness.instance).configuration;
  assert.ok(configuration);
  return configuration.listConfiguration();
}

export async function sessionCatalog(harness: GrokBuildAdapterHarness): Promise<AgentConfigurationCatalog> {
  const { configuration } = await harness.createSession();
  assert.equal(configuration.kind, 'selectable');
  if (configuration.kind !== 'selectable') throw new Error('Grok sessions list their configuration.');
  return configuration.listConfiguration();
}

export function selectField(catalog: AgentConfigurationCatalog, key: string): AgentSingleSelectConfigurationField {
  const field = catalog.fields.find((candidate) => candidate.key === key);
  assert.equal(field?.fieldKind, 'single_select');
  return field as AgentSingleSelectConfigurationField;
}

/** The model option ids that carry dependent options. */
export function modelsWithEntries(catalog: AgentConfigurationCatalog): string[] {
  return selectField(catalog, 'model').options.flatMap(({ optionId, dependentOptions }) => dependentOptions ? [optionId] : []);
}

/** A model option's one effort entry, or undefined when it carries none. */
export function effortEntry(catalog: AgentConfigurationCatalog, optionId: string): AgentConfigurationDependentOptions | undefined {
  const option = selectField(catalog, 'model').options.find((candidate) => candidate.optionId === optionId);
  assert.ok(option, `The model field does not offer ${optionId}.`);
  assert.ok((option.dependentOptions?.length ?? 0) <= 1);
  return option.dependentOptions?.[0];
}

export function optionLabels(options: AgentConfigurationDependentOptions['options'] | undefined) {
  return options?.map(({ optionId, label }) => [optionId, label]);
}

/** An opening that chooses a model and, optionally, one effort. */
export function grokBuildOpening(model: string, effort?: string): AgentSessionConfiguration {
  return {
    kind: 'selected', revision: parseAgentConfigurationRevisionId('grok-effort-opening'), catalogRevision: 1, selections: [
      { key: 'model', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: model } },
      ...(effort === undefined ? [] : [{ key: 'reasoning_effort', fieldRevision: 1, value: { fieldKind: 'single_select' as const, optionId: effort } }]),
    ],
  };
}
