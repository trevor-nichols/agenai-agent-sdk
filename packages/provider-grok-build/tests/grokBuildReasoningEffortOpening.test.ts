// ------------------------------------------------------------------------------------------------
//                grokBuildReasoningEffortOpening.test.ts - Opening on a model with an effort only that model lists
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { safeParseAgentSessionConfigurationFor } from '@agen-ai/agent-protocol';
import { GROK_BUILD_RECORDED_INITIALIZE, type GrokBuildJson, type GrokBuildPeerScript } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';
import {
  effortEntry, grokBuildOpening, initializeWith, instanceCatalog, optionLabels, recordedEffortRows, recordedModelRow, recordedModelRows,
  selectField, type GrokBuildRow,
} from './support/grokBuildReasoningEfforts.js';

/**
 * Variant A: Grok's own model is grok-4.5 in initialize and session/new, so the instance catalog's effort
 * field lists 4.5's menu, which has no xhigh, while grok-4.7's menu does.
 */
function variantA(extraModels: readonly GrokBuildRow[] = []): GrokBuildPeerScript {
  const sessionNew = GROK_BUILD_RECORDED_INITIALIZE().sessionNew as GrokBuildRow & { models: GrokBuildRow; configOptions: GrokBuildRow[] };
  const narrow = recordedEffortRows('grok-4.5').map(({ value, label, description }) => ({ value, name: label, description })) as GrokBuildJson[];
  return {
    initialize: initializeWith({ currentModelId: 'grok-4.5', availableModels: [...recordedModelRows(), ...extraModels] }),
    sessionNew: {
      ...sessionNew,
      models: { ...sessionNew.models, currentModelId: 'grok-4.5' },
      configOptions: sessionNew.configOptions.map((option) => option.id === 'model' ? { ...option, currentValue: 'grok-4.5' }
        : option.id === 'reasoning_effort' ? { ...option, currentValue: 'high', options: narrow } : option),
    },
  };
}

/** Variant B: two otherwise identical copies of grok-4.7, one whose xhigh row Grok selects as `deep`. */
function variantB(): GrokBuildPeerScript {
  const copy = (modelId: string, xhighId: string) => {
    const row = recordedModelRow('grok-4.7');
    const meta = row._meta as { reasoningEfforts: GrokBuildRow[] };
    return { ...row, modelId, _meta: { ...meta, reasoningEfforts: meta.reasoningEfforts.map((effort) =>
      effort.value === 'xhigh' ? { ...effort, id: xhighId } : effort) } } as GrokBuildRow;
  };
  return variantA([copy('grok-4.7-identity', 'xhigh'), copy('grok-4.7-aliased', 'deep')]);
}

const admits = (catalog: unknown, model: string, effort: string) =>
  safeParseAgentSessionConfigurationFor(catalog, grokBuildOpening(model, effort)).success;

test("an opening may pair grok-4.7 with xhigh although Grok's own model lists no xhigh", async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: variantA() });
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  // Control: the flat field describes Grok's own model, as before.
  assert.deepEqual(optionLabels(selectField(catalog, 'reasoning_effort').options),
    [['grok-default', 'Grok default (High)'], ['high', 'High'], ['low', 'Low'], ['medium', 'Medium']]);
  // Control: grok-4.5's own menu still refuses xhigh.
  assert.equal(admits(catalog, 'grok-4.5', 'xhigh'), false);
  assert.equal(admits(catalog, 'grok-4.7', 'xhigh'), true);
});

test('opening on grok-4.7 with xhigh sends Grok the model, then the effort', async (t) => {
  // Control: the provider already forwards an opening's pair through its startup setter.
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: variantA(), configuration: grokBuildOpening('grok-4.7', 'xhigh') });
  t.after(harness.cleanup);
  await harness.createSession();
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/set_config_option').map(({ params }) => {
    const { configId, value } = params as { configId: string; value: string };
    return [configId, value];
  }), [['model', 'grok-4.7'], ['reasoning_effort', 'xhigh']]);
});

test("an identity-mapped copy of grok-4.7 admits xhigh, and a copy whose xhigh Grok selects by another id admits nothing new", async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: variantB() });
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  // Controls: the aliased copy stays unknown, so the flat field still decides its pair.
  assert.equal(effortEntry(catalog, 'grok-4.7-aliased'), undefined);
  assert.equal(admits(catalog, 'grok-4.7-aliased', 'xhigh'), false);
  assert.ok(effortEntry(catalog, 'grok-4.7-identity')?.options.some(({ optionId }) => optionId === 'xhigh'));
  assert.equal(admits(catalog, 'grok-4.7-identity', 'xhigh'), true);
});
