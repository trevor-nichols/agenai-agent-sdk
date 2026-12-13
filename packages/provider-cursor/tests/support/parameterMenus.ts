// ------------------------------------------------------------------------------------------------
//                parameterMenus.ts - Cursor catalogs over the synthetic or varied model lists, and their menus
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import {
  parseAgentConfigurationRevisionId, safeParseAgentSessionConfigurationFor,
  type AgentConfigurationCatalog, type AgentConfigurationDependentOptions, type AgentSessionConfiguration,
  type AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';
import type { SDKModel } from '@cursor/sdk';
import { createScriptedCursorSdk } from '../../src/testing/index.js';
import { syntheticModels } from '../../src/testing/fixtures/syntheticModels.js';
import type { CursorProviderOptions } from '../../src/node/index.js';
import { open } from '../support.js';
import { fixture } from './credentialPorts.js';

export type CursorModelRow = Record<string, unknown>;
export const SENTINEL = { optionId: 'cursor-default', label: 'Cursor default' } as const;
export const PARAMETER_FIELDS = ['context', 'effort', 'fast', 'reasoning', 'reasoning_effort', 'thinking']
  .map((id) => `model-param.${id}`);

export const catalogModels = (): CursorModelRow[] => structuredClone(syntheticModels).map((row) => ({ ...row }));

/** A catalog row under a new ID, with no aliases, and the given properties replaced. */
export function variant(id: string, source: string, changes: CursorModelRow = {}): CursorModelRow {
  const row = catalogModels().find((entry) => entry.id === source);
  assert(row, source);
  return { ...row, id, aliases: [], ...changes };
}

/** The row's `parameters` with one parameter's `values` replaced, or the parameter itself when `values` is a function. */
export function withParameter(row: CursorModelRow, id: string, values: unknown): unknown[] {
  assert(Array.isArray(row.parameters));
  return row.parameters.map((parameter: { id: string }) => parameter.id !== id ? parameter
    : typeof values === 'function' ? values(parameter) : { ...parameter, values });
}

/** A Cursor instance whose scripted SDK lists `models`; the scripted SDK records each native call. */
export async function cursorInstance(t: TestContext, models: readonly unknown[], options: CursorProviderOptions = {}) {
  const native = createScriptedCursorSdk(fixture, { nativeCatalog: true });
  const sdk = { ...native, Cursor: { ...native.Cursor, models: { async list() { return structuredClone(models) as SDKModel[]; } } } };
  const { registry, instance } = await open({ ...options, sdk: async () => sdk });
  t.after(() => registry.dispose());
  return { instance, native };
}

/** The same instance with its listed instance catalog. */
export async function cursorWith(t: TestContext, models: readonly unknown[], options: CursorProviderOptions = {}) {
  const { instance, native } = await cursorInstance(t, models, options);
  return { instance, native, catalog: await instance.configuration!.listConfiguration() };
}

export function selectField(catalog: AgentConfigurationCatalog, key: string): AgentSingleSelectConfigurationField {
  const field = catalog.fields.find((entry) => entry.key === key);
  assert(field?.fieldKind === 'single_select', key);
  return field;
}

export const optionIds = (field: AgentSingleSelectConfigurationField) => field.options.map(({ optionId }) => optionId);

export function menus(catalog: AgentConfigurationCatalog, model: string): readonly AgentConfigurationDependentOptions[] | undefined {
  const option = selectField(catalog, 'model').options.find(({ optionId }) => optionId === model);
  assert(option, model);
  return option.dependentOptions;
}

export const menu = (catalog: AgentConfigurationCatalog, model: string, parameter: string) =>
  menus(catalog, model)?.find(({ fieldKey }) => fieldKey === `model-param.${parameter}`);

/** Each menu as its option IDs, keyed by parameter, with the advertised default last. */
export function menuShapes(catalog: AgentConfigurationCatalog, model: string) {
  return Object.fromEntries((menus(catalog, model) ?? []).map(({ fieldKey, options, defaultOptionId }) => [
    fieldKey.slice('model-param.'.length),
    [...options.map(({ optionId }) => optionId), ...(defaultOptionId === undefined ? [] : [`default=${defaultOptionId}`])],
  ]));
}

/** The opening configuration a host sends for `choices`, at the catalog's revisions. */
export function opening(catalog: AgentConfigurationCatalog, choices: Readonly<Record<string, string>>): AgentSessionConfiguration {
  return {
    kind: 'selected', revision: parseAgentConfigurationRevisionId('selected:parameter-menus'), catalogRevision: catalog.revision,
    selections: Object.keys(choices).sort().map((key) => ({
      key, fieldRevision: selectField(catalog, key).revision, value: { fieldKind: 'single_select', optionId: choices[key]! },
    })),
  };
}

export const admits = (catalog: AgentConfigurationCatalog, choices: Readonly<Record<string, string>>) =>
  safeParseAgentSessionConfigurationFor(catalog, opening(catalog, choices)).success;
