// ------------------------------------------------------------------------------------------------
//                dependentConfiguration.test.ts - OpenCode's per-model variants and session opening
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { safeParseAgentSessionConfigurationFor, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';

import { openCodeRecordingPath } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';

const TERRA = 'openai/gpt-6.1-terra';
const DEFAULT = 'opencode-default';
const SENTINEL = {
  optionId: DEFAULT, label: 'OpenCode default',
  description: "OpenCode chooses this setting from the user's OpenCode configuration or its own defaults.",
};

function field(catalog: AgentConfigurationCatalog, key: string) {
  const found = catalog.fields.find((field) => field.key === key);
  assert.ok(found?.fieldKind === 'single_select');
  return found;
}

function variantEntries(catalog: AgentConfigurationCatalog) {
  return Object.fromEntries(field(catalog, 'model').options.map(({ optionId, dependentOptions }) => [optionId, dependentOptions]));
}

const menu = (...ids: string[]) => [{ fieldKey: 'variant', options: [...ids, DEFAULT].sort()
  .map((optionId) => optionId === DEFAULT ? SENTINEL : { optionId, label: optionId }) }];

test('all six recorded explicit models publish their complete variant menus', async (t) => {
  const harness = await createOpenCodeHarness({ events: [] });
  t.after(harness.dispose);
  const catalog = await harness.instance.configuration!.listConfiguration();
  // Controls: the harness-default model has no entry and the flat list still describes OpenCode's own default model.
  assert.equal(field(catalog, 'model').currentValue, DEFAULT);
  assert.equal(variantEntries(catalog)[DEFAULT], undefined);
  const standard = ['high', 'low', 'max', 'medium', 'xhigh'];
  assert.deepEqual(field(catalog, 'variant').options.map(({ optionId }) => optionId), ['high', 'low', 'max', 'medium', DEFAULT, 'xhigh']);
  // Exact descriptors also check that OpenCode advertises no per-model defaultOptionId.
  assert.deepEqual(variantEntries(catalog), {
    [DEFAULT]: undefined,
    'openai/gpt-6-luna': menu(...standard, 'none'),
    'openai/gpt-6.1-sol': menu(...standard),
    [TERRA]: menu(...standard, 'none'),
    'opencode/big-pickle': menu(),
    'opencode/flint-40b-free': menu(...standard),
    'opencode/nemotron-3.5-super-vl-free': menu('high', 'low', 'medium', 'minimal', 'none', 'xhigh'),
  });
});

test('recorded opening pairs use the selected model\'s menu', async (t) => {
  const harness = await createOpenCodeHarness({ events: [] });
  t.after(harness.dispose);
  const catalog = await harness.instance.configuration!.listConfiguration();
  const pair = (model: string, variant: string) => openCodeSelectedConfiguration([
    { key: 'model', optionId: model }, { key: 'variant', optionId: variant },
  ]);
  const refuses = (model: string, variant: string) => {
    const result = safeParseAgentSessionConfigurationFor(catalog, pair(model, variant));
    assert.equal(result.success, false);
    assert.deepEqual(result.issues.map(({ path }) => path), [['selections', 1, 'value', 'optionId']]);
  };

  await t.test('control: Sol still refuses none', () => refuses('openai/gpt-6.1-sol', 'none'));
  await t.test('admits Terra with none even though the flat list lacks it', () => {
    const configuration = pair(TERRA, 'none');
    const result = safeParseAgentSessionConfigurationFor(catalog, configuration);
    assert.ok(result.success);
    assert.deepEqual(result.data, configuration);
  });
  await t.test('refuses Big Pickle with high even though the flat list offers it', () => refuses('opencode/big-pickle', 'high'));
});

test('a scripted session on Terra lists its current model\'s entry', async (t) => {
  const harness = await createOpenCodeHarness({ events: ['model-variant'] });
  t.after(harness.dispose);
  const session = await harness.createSession(openCodeSelectedConfiguration([
    { key: 'model', optionId: TERRA }, { key: 'variant', optionId: 'none' },
  ]));
  await runOpenCodeTurn(session, openCodeTurn('Say hi'));
  await t.test('control: the first native write carries Terra and none', () => {
    const write = harness.requests().find(({ method, path }) => method === 'POST' && String(path).endsWith('/model'));
    assert.deepEqual(write?.body?.model, { providerID: 'openai', id: 'gpt-6.1-terra', variant: 'none' });
  });
  await t.test('the current entry is present and satisfies list-time conformance', async () => {
    assert.equal(session.configuration.kind, 'selectable');
    const catalog = await session.configuration.listConfiguration();
    const { currentValue } = field(catalog, 'model');
    assert.equal(currentValue, TERRA);
    assert.deepEqual(variantEntries(catalog)[currentValue], menu('high', 'low', 'max', 'medium', 'none', 'xhigh'));
    assert.equal(findConfigurationDependentOptionsIssue(catalog), undefined);
  });
});

test('incomplete menus are omitted whole beside complete menus with duplicates and native default', async (t) => {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  const { variants: _variants, ...terra } = catalogs.models.data[0] as Record<string, unknown>;
  const high = { id: 'high' };
  catalogs.models.data = [
    { ...terra, id: 'missing' },
    { ...terra, id: 'non-array', variants: 'x' },
    { ...terra, id: 'invalid-row', variants: [high, { id: 7 }] },
    { ...terra, id: 'reserved', variants: [high, { id: DEFAULT }] },
    { ...terra, id: 'whitespace', variants: [high, { id: ' high' }] },
    { ...terra, id: 'too-long', variants: [high, { id: '😀'.repeat(129) }] },
    { ...terra, id: 'complete', variants: [high, { id: 'default' }, high] },
  ];
  const harness = await createOpenCodeHarness({ events: [], catalogs });
  t.after(harness.dispose);
  const actual = variantEntries(await harness.instance.configuration!.listConfiguration());
  assert.deepEqual(actual, {
    [DEFAULT]: undefined,
    'openai/complete': menu('high'),
    'openai/invalid-row': undefined,
    'openai/missing': undefined,
    'openai/non-array': undefined,
    'openai/reserved': undefined,
    'openai/too-long': undefined,
    'openai/whitespace': undefined,
  });
});

test('a chosen model reported only as OpenCode\'s default still resolves to its variant menu', async (t) => {
  const harness = await createOpenCodeHarness({ events: [] });
  t.after(harness.dispose);
  const model = 'openai/gpt-6.2-sol';
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: model }]));
  assert.equal(session.configuration.kind, 'selectable');
  const catalog = await session.configuration.listConfiguration();
  // Control: the choice keeps its unlisted label and the flat variant field still resolves the default model.
  assert.equal(field(catalog, 'model').options.find(({ optionId }) => optionId === model)?.label, model);
  assert.deepEqual(field(catalog, 'variant').options.map(({ optionId }) => optionId), ['high', 'low', 'max', 'medium', DEFAULT, 'xhigh']);
  assert.deepEqual(variantEntries(catalog)[model], menu('high', 'low', 'max', 'medium', 'xhigh'));
});
