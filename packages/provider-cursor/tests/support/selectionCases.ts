// ------------------------------------------------------------------------------------------------
//                selectionCases.ts - Admission and catalog choices for the attended Cursor test
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';
import { parseAgentConfigurationRevisionId, type AgentConfigurationCatalog, type AgentSessionConfiguration } from '@agen-ai/agent-protocol';
import { CURSOR_DEFAULT_OPTION, CURSOR_PROVIDER_KEY } from '@agen-ai/provider-cursor';
import { readLiveSmokeSettings } from '@agen-ai/provider-kit/testing';
import type { ModelSelection, SDKModel } from '@cursor/sdk';
import { z } from 'zod/v4';

// Only this fixed vocabulary may cross from a live SDK process to the test log.
const count = z.int().nonnegative();
export const selectionReceipt = z.strictObject({
  stage: z.enum(['signed-out', 'browser', 'discovery', 'catalog', 'opening', 'turn', 'comparison', 'cleanup', 'complete']),
  loginStarted: z.boolean(), signedIn: z.boolean(), rematerialized: z.boolean(),
  discoveryOnly: z.boolean(), advertised: z.boolean(),
  counts: z.strictObject({ creates: count, sends: count, streams: count, waits: count }),
  terminals: count, completed: count, settled: count, verified: count, additionalParams: count,
  explicit: z.boolean(), resolution: z.enum(['unverified', 'alias', 'max', 'unavailable', 'outside_budget']),
  closed: count, signedOut: z.boolean(), disposed: z.boolean(),
  cleanupOwed: z.enum(['session', 'registry']).optional(),
});
export type SelectionReceipt = z.infer<typeof selectionReceipt>;

export function selectionSettings(env: NodeJS.ProcessEnv) {
  if (env.AGEN_AI_CURSOR_SELECTION_PROOF !== '1' || env.AGEN_AI_CURSOR_OWNER_ATTENDING !== '1'
    || env.AGEN_AI_LIVE_SMOKE !== '1' || env.AGEN_AI_LIVE_SMOKE_PROVIDERS !== CURSOR_PROVIDER_KEY
    || env.AGEN_AI_LIVE_SMOKE_CREDENTIALS !== 'harness-login' || env.AGEN_AI_LIVE_SMOKE_LOGIN_FLOW !== 'browser') return;
  const settings = readLiveSmokeSettings(CURSOR_PROVIDER_KEY, { env });
  if (!settings.enabled || settings.keepWorkspace || settings.workspace) throw new Error('Invalid isolated selection proof settings.');
  const mode = env.AGEN_AI_CURSOR_SELECTION_CASE ?? 'explicit';
  const ceiling = env.AGEN_AI_CURSOR_SELECTION_MAX_SENDS ?? '1';
  if (mode !== 'explicit' && mode !== 'control') throw new Error('Invalid Cursor selection case.');
  if (ceiling !== '1' && ceiling !== '2') throw new Error('Invalid Cursor selection send limit.');
  const maximumSends: 1 | 2 = ceiling === '2' ? 2 : 1;
  return { mode, maximumSends, model: settings.model ?? 'composer-2.5' } as const;
}

export type SelectionSettings = NonNullable<ReturnType<typeof selectionSettings>>;
export type SelectionCase = {
  kind: 'explicit' | 'alias' | 'max';
  requested: ModelSelection;
  expectedId: string;
  configuration: AgentSessionConfiguration;
};

const explicitFast = { id: 'fast', value: 'false' };

function uniqueRow(models: readonly SDKModel[], id: string) {
  const rows = models.filter(row => row.id === id || row.aliases?.includes(id));
  return rows.length === 1 ? rows[0] : undefined;
}

function nativeChoice(models: readonly SDKModel[], { requested, expectedId, kind }: SelectionCase) {
  const row = uniqueRow(models, requested.id);
  if (!row || row.id !== expectedId) return false;
  if (kind === 'alias') return requested.id !== expectedId;
  const params = requested.params ?? [];
  if (row.aliases?.includes('auto')) return false;
  for (const pair of params) {
    const parameters = row.parameters?.filter(parameter => parameter.id === pair.id);
    if (parameters?.length !== 1 || parameters[0]?.values.filter(option => option.value === pair.value).length !== 1) return false;
  }
  if (kind === 'explicit') return true;
  const matches = row.variants?.filter(variant => params.every(parameter =>
    variant.params.some(pair => pair.id === parameter.id && pair.value === parameter.value))) ?? [];
  return matches.some(variant => variant.params.length === params.length)
    && matches.every(variant => variant.isMaxMode === true);
}

function projectSelection(catalog: AgentConfigurationCatalog, kind: SelectionCase['kind'],
  requested: ModelSelection): AgentSessionConfiguration | undefined {
  const model = catalog.fields.find(field => field.key === 'model');
  if (model?.fieldKind !== 'single_select') return;
  const choice = model.options.find(option => option.optionId === requested.id);
  const options = new Map([['model', kind === 'alias' ? CURSOR_DEFAULT_OPTION : requested.id]]);
  for (const { id, value } of requested.params ?? []) {
    const key = `model-param.${id}`;
    if (options.has(key) || value === CURSOR_DEFAULT_OPTION || !choice?.dependentOptions
      ?.find(entry => entry.fieldKey === key)?.options.some(entry => entry.optionId === value)) return;
    options.set(key, value);
  }
  const selections = [];
  for (const [key, optionId] of options) {
    const field = catalog.fields.find(entry => entry.key === key);
    if (field?.fieldKind !== 'single_select' || !field.options.some(entry => entry.optionId === optionId)) return;
    selections.push({ key, fieldRevision: field.revision, value: { fieldKind: 'single_select' as const, optionId } });
  }
  return {
    kind: 'selected', revision: parseAgentConfigurationRevisionId('selected:qualification'), catalogRevision: catalog.revision, selections,
  };
}

// Test the original request against both views. A raw option can survive
// even when Cursor's public per-model menu no longer admits it. Never run
// the preference picker again to substitute a different eligible control.
export function stillAdvertised(catalog: AgentConfigurationCatalog, models: readonly SDKModel[], choice: SelectionCase) {
  return nativeChoice(models, choice)
    && isDeepStrictEqual(projectSelection(catalog, choice.kind, choice.requested), choice.configuration);
}

export function selectionCase(catalog: AgentConfigurationCatalog, models: readonly SDKModel[], id: string,
  mode: SelectionSettings['mode']): SelectionCase | undefined {
  function candidate(kind: SelectionCase['kind'], requested: ModelSelection, expectedId: string): SelectionCase | undefined {
    const configuration = projectSelection(catalog, kind, requested);
    if (!configuration) return;
    const choice = { kind, requested, expectedId, configuration };
    return nativeChoice(models, choice) ? choice : undefined;
  }

  const row = uniqueRow(models, id);
  const explicit = row?.id === id && id !== 'auto' && id !== CURSOR_DEFAULT_OPTION ? row : undefined;
  if (mode === 'explicit') {
    if (!explicit) return;
    return candidate('explicit', { id, params: [{ ...explicitFast }] }, id);
  }

  const target = uniqueRow(models, 'auto')?.id;
  if (target && target !== 'auto') return candidate('alias', { id: 'auto' }, target);

  // Use only an advertised variant of the selected model for which every
  // matching row requires max mode. Never send maxMode ourselves.
  const variants = explicit?.variants ?? [];
  for (const variant of variants) {
    if (!variant.isMaxMode || !variant.params.length) continue;
    const params = variant.params.map(({ id, value }) => ({ id, value }));
    // L1 already tests this selection. This also applies to a later control-only invocation.
    if (params.length === 1 && params[0]?.id === explicitFast.id && params[0].value === explicitFast.value) continue;
    const control = candidate('max', { id, params }, id);
    if (control) return control;
  }
  return;
}
