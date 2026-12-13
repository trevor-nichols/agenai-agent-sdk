// ------------------------------------------------------------------------------------------------
//                grokBuildReasoningEffortPublication.test.ts - Per-model efforts through the display policy and credentials
// ------------------------------------------------------------------------------------------------

import { createRedactingDisplayPolicy } from '@agen-ai/provider-kit/node';

import assert from 'node:assert/strict';
import test from 'node:test';

import { readGrokBuildFixture, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';
import {
  effortEntry, effortRow, initializeWith, instanceCatalog, modelsWithEntries, recordedModelRows, selectField, type GrokBuildRow,
} from './support/grokBuildReasoningEfforts.js';

type MenuChange = (efforts: GrokBuildRow[]) => GrokBuildRow[];

/** The recorded models, with rows changed or added in the named models' menus. */
function modelStateWith(changes: Readonly<Record<string, MenuChange>>): GrokBuildJson {
  const availableModels = recordedModelRows().map((row) => {
    const change = changes[String(row.modelId)];
    const meta = row._meta as GrokBuildRow & { reasoningEfforts: GrokBuildRow[] };
    return change ? { ...row, _meta: { ...meta, reasoningEfforts: change(meta.reasoningEfforts) } } : row;
  });
  return { currentModelId: 'grok-4.7', availableModels };
}

const describeHigh = (description: string): MenuChange => (efforts) =>
  efforts.map((effort) => effort.value === 'high' ? { ...effort, description } : effort);

test("a non-current model's efforts pass the display policy once, and a menu with an id it may not show is left out whole", async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { displayPolicy: createRedactingDisplayPolicy() },
    script: { initialize: initializeWith(modelStateWith({
      'grok-4.6': describeHigh('Sends Bearer abcdefghijklmnop'),
      'grok-4.5': (efforts) => [...efforts, effortRow('xai-0123456789abcdef', 'Keyed')],
    })) },
  });
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  // Control: neither secret is published.
  assert.deepEqual(['abcdefghijklmnop', '0123456789abcdef'].filter((secret) => JSON.stringify(catalog).includes(secret)), []);
  const entry = effortEntry(catalog, 'grok-4.6');
  assert.deepEqual([entry?.fieldKey, entry?.defaultOptionId], ['reasoning_effort', 'high']);
  assert.equal(entry?.options.find(({ optionId }) => optionId === 'high')?.description, 'Sends Bearer [redacted]');
  // grok-4.5's keyed effort leaves its menu unknown, beside siblings that keep theirs.
  assert.deepEqual(modelsWithEntries(catalog), ['grok-4.6', 'grok-4.7', 'grok-4.7-build-fast']);
});

test('nested effort wording is the same text the flat field shows under a policy that is not idempotent', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { displayPolicy: (value, { kind }) => kind === 'display' ? `[${value}]` : value },
  });
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  const flat = selectField(catalog, 'reasoning_effort').options;
  // Control: the flat field maps Grok's text once.
  assert.deepEqual(flat.slice(0, 2).map(({ label }) => label), ['Grok default ([High])', '[High]']);
  assert.deepEqual(effortEntry(catalog, 'grok-4.7')?.options, flat);
  assert.equal(effortEntry(catalog, 'grok-4.6')?.options.find(({ optionId }) => optionId === 'high')?.description,
    '[Higher implementation quality with extensive reasoning]');
});

test('a menu with an effort id that carries a supplied credential is left out under the credential guard alone', async (t) => {
  const credential = 'fixture-model-credential';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { env: { PATH: '/usr/bin:/bin', MODEL_AUTH: credential }, credentialEnvKeys: ['MODEL_AUTH'] },
    script: { initialize: initializeWith(modelStateWith({ 'grok-4.6': (efforts) => [...efforts, effortRow(`max-${credential}`, 'Max')] })) },
  });
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  // Control: the listing succeeds without the credential.
  assert.equal(JSON.stringify(catalog).includes(credential), false);
  assert.deepEqual(modelsWithEntries(catalog), ['grok-4.5', 'grok-4.7', 'grok-4.7-build-fast']);
});

test("a menu whose composed Grok default label spells a supplied credential is left out, while the listing succeeds", async (t) => {
  const credential = 'Grok default (Odd)';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { env: { PATH: '/usr/bin:/bin', MODEL_AUTH: credential }, credentialEnvKeys: ['MODEL_AUTH'] },
    script: { initialize: initializeWith({ currentModelId: 'grok-4.7', availableModels: [
      ...recordedModelRows(),
      { modelId: 'grok-odd', _meta: { supportsReasoningEffort: true, reasoningEffort: 'odd', reasoningEfforts: [effortRow('odd', 'Odd'), effortRow('high', 'High')] } },
    ] }) },
  });
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  assert.equal(JSON.stringify(catalog).includes(credential), false);
  assert.deepEqual(modelsWithEntries(catalog), ['grok-4.5', 'grok-4.6', 'grok-4.7', 'grok-4.7-build-fast']);
});

test('a quota credential registered after Grok listed its menus drops the one menu that names it', async (t) => {
  const late = 'late-registered-quota-credential';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: {
      accountQuotaToken: async () => late,
      fetch: async () => Response.json(readGrokBuildFixture<{ examples: { exactNativeOutput: unknown } }>('account-quota/grok-build.json').examples.exactNativeOutput),
    },
    script: { initialize: initializeWith(modelStateWith({ 'grok-4.6': describeHigh(`Routed with ${late}`) })) },
  });
  t.after(harness.cleanup);
  // Before the quota read the provider does not know the token, as for any other Grok text.
  assert.equal(effortEntry(await instanceCatalog(harness), 'grok-4.6')?.options.find(({ optionId }) => optionId === 'high')?.description,
    `Routed with ${late}`);
  const quota = (await harness.instance).accountQuota;
  assert.equal(quota.kind, 'query_and_observe');
  if (quota.kind !== 'query_and_observe') return;
  assert.equal((await quota.query({ signal: AbortSignal.timeout(3_000) })).state, 'available');
  const catalog = await instanceCatalog(harness);
  assert.deepEqual(modelsWithEntries(catalog), ['grok-4.5', 'grok-4.7', 'grok-4.7-build-fast']);
  assert.equal(JSON.stringify(catalog).includes(late), false);
});
