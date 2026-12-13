// ------------------------------------------------------------------------------------------------
//                grokBuildReasoningEffortMenus.test.ts - Each Grok model's own effort menu, when it is whole
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { grokBuildModelState } from '../src/node/effectiveSettings.js';
import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';
import {
  effortEntry, effortRow, grokBuildOpening, initializeWith, instanceCatalog, modelsWithEntries, optionLabels, recordedEffortRows,
  recordedModelRows, selectField, sessionCatalog, type GrokBuildRow,
} from './support/grokBuildReasoningEfforts.js';

const ROWS = [effortRow('high', 'High', { default: true }), effortRow('low', 'Low')];
const parsed = (meta: GrokBuildRow) => grokBuildModelState({ availableModels: [{ modelId: 'grok-test', _meta: meta }] }).models[0]!;
const supported = (reasoningEfforts: unknown) => ({ supportsReasoningEffort: true, reasoningEffort: 'high', reasoningEfforts }) as GrokBuildRow;

test('every recorded Grok model has a whole menu whose flagged default is high', () => {
  const { models } = grokBuildModelState({ availableModels: recordedModelRows() });
  assert.deepEqual(models.map((model) => [model.model, model.reasoningEffortsComplete, model.markedDefaultReasoningEffort]), [
    ['grok-4.7', true, 'high'], ['grok-4.7-build-fast', true, 'high'], ['grok-4.6', true, 'high'], ['grok-4.5', true, 'high'],
  ]);
});

// In each row the flat list is the control and the completeness flag the assertion under test.
for (const [name, meta, complete, efforts] of [
  ['a model without effort support, which Grok sends with neither the flag nor a list', {}, true, []],
  ['a list without the support flag', { reasoningEfforts: ROWS }, false, []],
  ['an explicit false flag, which Grok never sends', { supportsReasoningEffort: false }, false, []],
  ['a supported model with no list', { supportsReasoningEffort: true }, false, []],
  ['a supported model with an empty list', supported([]), false, []],
  ['a supported model with a list that is not an array', supported({ high: ROWS[0]! }), false, []],
  ['a row with an invalid value', supported([...ROWS, { value: 42, label: 'Broken' }]), false, ['high', 'low']],
  ['a row that is not an object', supported([...ROWS, 'medium']), false, ['high', 'low']],
  ['a repeated value', supported([...ROWS, effortRow('high', 'Again')]), false, ['high', 'low']],
  ['a row published through its id', supported([{ id: 'medium', value: 42, label: 'Medium' }, ...ROWS]), false, ['medium', 'high', 'low']],
  ['a selector alias', supported([effortRow('xhigh', 'Deep', { id: 'deep' }), ...ROWS]), false, ['xhigh', 'high', 'low']],
  ['rows whose id is absent, which Grok reads as the value', supported(ROWS.map(({ id: _id, ...row }) => row)), true, ['high', 'low']],
  ['rows with properties Grok may add later', supported(ROWS.map((row) => ({ ...row, fixture_additive_field: 'optional' }))), true, ['high', 'low']],
] as const) {
  test(`Grok's menu is ${complete ? 'whole' : 'not whole'} for ${name}`, () => {
    const model = parsed(meta as GrokBuildRow);
    assert.deepEqual(model.reasoningEfforts.map(({ effort }) => effort), efforts);
    assert.equal(model.reasoningEffortsComplete, complete);
  });
}

test("the flagged row is the model's marked default even when Grok reports another effort", () => {
  const model = parsed({ ...supported(ROWS), reasoningEffort: 'low' });
  // Control: the reported effort still names the default the flat sentinel label shows.
  assert.equal(model.defaultReasoningEffort, 'low');
  assert.equal(model.markedDefaultReasoningEffort, 'high');
  assert.equal(parsed(supported([effortRow('low', 'Low', { default: true }), effortRow('high', 'High', { default: true })]))
    .markedDefaultReasoningEffort, 'low');
  const unflagged = parsed(supported([effortRow('high', 'High'), effortRow('low', 'Low')]));
  assert.deepEqual([unflagged.reasoningEffortsComplete, unflagged.markedDefaultReasoningEffort], [true, undefined]);
});

test('every recorded model option carries its own efforts with its own wording and flagged default', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted');
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  // Controls: Grok default runs a model not known in advance, and the flat field still lists only Grok's own model.
  assert.equal(effortEntry(catalog, 'grok-default'), undefined);
  assert.deepEqual(selectField(catalog, 'reasoning_effort').options.map(({ optionId }) => optionId), ['grok-default', 'high', 'low', 'medium', 'xhigh']);
  assert.deepEqual(modelsWithEntries(catalog), ['grok-4.5', 'grok-4.6', 'grok-4.7', 'grok-4.7-build-fast']);
  const entries = modelsWithEntries(catalog).map((model) => effortEntry(catalog, model)!);
  assert.deepEqual(entries.map(({ fieldKey, defaultOptionId }) => [fieldKey, defaultOptionId]), Array(4).fill(['reasoning_effort', 'high']));
  assert.deepEqual([entries.reduce((total, { options }) => total + options.length, 0), Math.max(...entries.map(({ options }) => options.length))], [19, 5]);
  assert.deepEqual(effortEntry(catalog, 'grok-4.5')?.options.map(({ optionId, label, description }) => [optionId, label, description]), [
    ['grok-default', 'Grok default (High)', "Uses Grok's own value for this setting."],
    ['high', 'High', 'Highest implementation quality with extensive reasoning'],
    ['low', 'Low', 'Quick, fast implementations'],
    ['medium', 'Medium', 'Balanced effort with standard implementation and testing'],
  ]);
  assert.deepEqual(effortEntry(catalog, 'grok-4.7')?.options.find(({ optionId }) => optionId === 'xhigh'),
    { optionId: 'xhigh', label: 'Extra High', description: 'Use the extra-high reasoning setting.' });
});

const LONG = 'L'.repeat(200);
const perModel: GrokBuildRow = {
  currentModelId: 'grok-4.7',
  availableModels: [
    { modelId: 'grok-4.7', name: 'Grok 4.7', _meta: { supportsReasoningEffort: true, reasoningEffort: 'low',
      reasoningEfforts: [effortRow('xhigh', 'Extra High'), effortRow('high', 'High', { default: true }), effortRow('low', 'Low')] } },
    { modelId: 'grok-4.5', name: 'Grok 4.5', _meta: { supportsReasoningEffort: true, reasoningEffort: 'medium',
      reasoningEfforts: [effortRow('high', 'High', { default: true }), effortRow('medium', 'Medium')] } },
    { modelId: 'grok-long', name: 'Grok Long', _meta: { supportsReasoningEffort: true, reasoningEffort: 'high', reasoningEfforts: [effortRow('high', LONG)] } },
    { modelId: 'grok-plain', name: 'Grok Plain', _meta: { totalContextTokens: 256000 } },
    { modelId: 'grok-legacy', name: 'Grok Legacy', _meta: { supportsReasoningEffort: true, reasoningEffort: 'high' } },
  ],
};

test("each entry's Grok default names that model's own effort, bounded as the flat one is", async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { initialize: initializeWith(perModel) } });
  t.after(harness.cleanup);
  const catalog = await instanceCatalog(harness);
  // Control: the flat sentinel still names Grok's own model's reported effort.
  assert.equal(selectField(catalog, 'reasoning_effort').options.find(({ optionId }) => optionId === 'grok-default')?.label, 'Grok default (Low)');
  const shown = (model: string) => {
    const entry = effortEntry(catalog, model);
    return entry && [entry.defaultOptionId, optionLabels(entry.options)];
  };
  assert.deepEqual(shown('grok-4.7'), ['high', [['grok-default', 'Grok default (Low)'], ['high', 'High'], ['low', 'Low'], ['xhigh', 'Extra High']]]);
  assert.deepEqual(shown('grok-4.5'), ['high', [['grok-default', 'Grok default (Medium)'], ['high', 'High'], ['medium', 'Medium']]]);
  assert.deepEqual(shown('grok-long'), [undefined, [['grok-default', `Grok default (${LONG.slice(0, 185)})`], ['high', LONG]]]);
  assert.deepEqual(shown('grok-plain'), [undefined, [['grok-default', 'Grok default']]]);
  // Beside complete siblings: Grok falls back to legacy efforts it does not list, so this menu is unknown.
  assert.equal(shown('grok-legacy'), undefined);
});

test('a reserved, aliased or overlong effort leaves its model without an entry while a sibling keeps its own', async (t) => {
  const state = {
    currentModelId: 'grok-4.7',
    availableModels: [
      ...recordedModelRows().filter(({ modelId }) => modelId === 'grok-4.7'),
      ...[['grok-reserved-default', 'grok-default'], ['grok-reserved-choice', 'grok-session-choice']].map(([modelId, effort]) => ({ modelId,
        _meta: { supportsReasoningEffort: true, reasoningEfforts: [effortRow('high', 'High'), effortRow(effort!, 'Reserved')] } })),
      { modelId: 'grok-aliased', _meta: { supportsReasoningEffort: true, reasoningEfforts: [effortRow('high', 'High'), effortRow('xhigh', 'Deep', { id: 'deep' })] } },
      // 129 supplementary characters: within Grok's 160 code points, over the protocol's 256 UTF-16 units.
      { modelId: 'grok-overlong', _meta: { supportsReasoningEffort: true, reasoningEfforts: [effortRow('high', 'High'), effortRow('𝒶'.repeat(129), 'Long')] } },
    ],
  };
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { initialize: initializeWith(state) } });
  t.after(harness.cleanup);
  assert.deepEqual(modelsWithEntries(await instanceCatalog(harness)), ['grok-4.7']);
});

for (const hidden of ['none', 'an effort'] as const) {
  test(`a withheld session model's alias carries its entry ${hidden === 'none' ? 'when every effort may be shown' : 'unless an effort is withheld'}`, async (t) => {
    const withheld = new Set(['grok-4.6', ...hidden === 'none' ? [] : ['hidden-effort']]);
    const efforts = [...recordedEffortRows('grok-4.6'), ...hidden === 'none' ? [] : [effortRow('hidden-effort', 'Hidden')]];
    const rows = recordedModelRows().map((row) => row.modelId === 'grok-4.6'
      ? { ...row, _meta: { ...(row._meta as GrokBuildRow), reasoningEfforts: efforts } } : row);
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening('grok-4.6'),
      provider: { displayPolicy: (value, { kind }) => kind === 'identity' && withheld.has(value) ? undefined : value },
      script: { initialize: initializeWith({ currentModelId: 'grok-4.7', availableModels: rows }) },
    });
    t.after(harness.cleanup);
    const catalog = await sessionCatalog(harness);
    assert.equal(selectField(catalog, 'model').currentValue, 'grok-session-choice');
    assert.deepEqual(modelsWithEntries(catalog), ['grok-4.5', 'grok-4.7', 'grok-4.7-build-fast', ...hidden === 'none' ? ['grok-session-choice'] : []]);
    if (hidden === 'none') {
      assert.deepEqual(effortEntry(catalog, 'grok-session-choice')?.options.map(({ optionId, description }) => [optionId, description]), [
        ['grok-default', "Uses Grok's own value for this setting."], ['high', 'Higher implementation quality with extensive reasoning'],
        ['low', 'Quick, fast implementations'], ['medium', 'Balanced effort with standard implementation and testing'],
        ['xhigh', 'Highest effort and reasoning level'],
      ]);
    }
  });
}
