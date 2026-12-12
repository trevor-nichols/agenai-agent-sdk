// ------------------------------------------------------------------------------------------------
//                configurationEffortMenus.test.ts - Each model's own effort menu, and when Claude's row leaves it unknown (D7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';

import { claudeCodeConfigurationCatalog } from '../src/node/configuration.js';
import {
  effortEntry, effortMenu, listInstance, modelOption, opening, openSession, optionIds, RECORDED_LEVELS, RECORDED_MODELS, selectField,
  withModels, type ModelRow,
} from './support/effortMenus.js';
import { openTestInstance } from './support/harness.js';
import { assertLiveDependentOptions } from './support/liveDependentOptions.js';

const RECORDED_VALUES = ['default', 'opus', 'claude-fable-5-2[1m]', 'sonnet', 'haiku'];

test('live catalog witness counts recorded explicit models with effort menus, including zero', () => {
  const catalog = claudeCodeConfigurationCatalog({
    models: RECORDED_MODELS, permissionModes: [], root: false, revision: 1, selections: {}, effective: {},
  });
  const withoutMenus = { ...catalog, fields: catalog.fields.map((field) =>
    field.key === 'model' && field.fieldKind === 'single_select'
      ? { ...field, options: field.options.map(({ dependentOptions: _menus, ...option }) => option) } : field) };
  const reports: string[] = [];
  const reporter = { diagnostic: (message: string) => { reports.push(message); } };
  assertLiveDependentOptions(reporter, catalog);
  assertLiveDependentOptions(reporter, withoutMenus);
  assert.deepEqual(reports, [
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":5}',
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":0}',
  ]);
});

test('every recorded model carries its own effort menu before any session, and Claude default carries none', async (t) => {
  const { instance } = await openTestInstance(t, [withModels(RECORDED_MODELS)]);
  const catalog = await listInstance(instance);
  // Controls: the effort field keeps the default row's levels, with Claude default current.
  assert.deepEqual(optionIds(selectField(catalog, 'effort')), ['claude-default', ...RECORDED_LEVELS]);
  assert.equal(selectField(catalog, 'effort').currentValue, 'claude-default');
  assert.deepEqual(RECORDED_MODELS.map((row) => row.value), RECORDED_VALUES);
  for (const model of RECORDED_VALUES) assert.deepEqual(effortEntry(catalog, model), effortMenu(RECORDED_LEVELS), model);
  const sizes = selectField(catalog, 'model').options.flatMap((option) => option.dependentOptions ?? []).map((entry) => entry.options.length);
  assert.deepEqual([sizes.reduce((total, size) => total + size, 0), Math.max(...sizes)], [30, 6]);
  // Controls, after the menus above: Claude reports no default effort, and Claude default runs no model known in advance.
  for (const model of RECORDED_VALUES) assert.equal(Object.hasOwn(effortEntry(catalog, model)!, 'defaultOptionId'), false, model);
  assert.equal(modelOption(catalog, 'claude-default')?.dependentOptions, undefined);
});

/** Rows Claude reports as offering no effort at all: Claude default is their whole menu. */
const KNOWN_EMPTY: Readonly<Record<string, ModelRow>> = {
  'explicit false without levels': { supportsEffort: false },
  'explicit false with no levels': { supportsEffort: false, supportedEffortLevels: [] },
  'true with no levels': { supportsEffort: true, supportedEffortLevels: [] },
};

for (const [name, row] of Object.entries(KNOWN_EMPTY)) {
  test(`a row with ${name} offers only Claude default`, async (t) => {
    const { instance } = await openTestInstance(t, [withModels([...RECORDED_MODELS, { value: 'case', displayName: 'Case', ...row }])]);
    const catalog = await listInstance(instance);
    assert.deepEqual(effortEntry(catalog, 'case'), effortMenu([]));
  });
}

/** Rows whose menu Claude leaves unknown, each beside the recorded rows. */
const UNKNOWN: Readonly<Record<string, readonly ModelRow[]>> = {
  'neither property, as 2.1.328 reports a model without effort': [{}],
  'levels without support': [{ supportedEffortLevels: ['low'] }],
  'support that is not a boolean': [{ supportsEffort: 'true', supportedEffortLevels: ['low'] }],
  'support without levels': [{ supportsEffort: true }],
  'levels that are not a list': [{ supportsEffort: true, supportedEffortLevels: 'low' }],
  'a level that is not a string': [{ supportsEffort: true, supportedEffortLevels: ['low', 7] }],
  'a level listed twice': [{ supportsEffort: true, supportedEffortLevels: ['low', 'low'] }],
  'a level named claude-default': [{ supportsEffort: true, supportedEffortLevels: ['low', 'claude-default'] }],
  'a level with surrounding whitespace': [{ supportsEffort: true, supportedEffortLevels: ['low', ' high'] }],
  'a level past the protocol id length in UTF-16 units': [{ supportsEffort: true, supportedEffortLevels: ['low', '𝑥'.repeat(129)] }],
  'explicit false with levels': [{ supportsEffort: false, supportedEffortLevels: ['low'] }],
  'a model value two rows share': [{ supportsEffort: true, supportedEffortLevels: ['low'] }, { supportsEffort: true, supportedEffortLevels: ['high'] }],
};

for (const [name, rows] of Object.entries(UNKNOWN)) {
  test(`a row with ${name} carries no menu, and stays selectable`, async (t) => {
    const cases = rows.map((row) => ({ value: 'case', displayName: 'Case', ...row }));
    const { instance } = await openTestInstance(t, [withModels([...RECORDED_MODELS, ...cases])]);
    const catalog = await listInstance(instance);
    // Witness: a complete sibling carries its menu, so the absence below is the rule's.
    assert.deepEqual(effortEntry(catalog, 'opus'), effortMenu(RECORDED_LEVELS));
    assert.ok(modelOption(catalog, 'case'));
    assert.equal(effortEntry(catalog, 'case'), undefined);
  });
}

test("a session's own initialization reports rows read by the same rule, for the session and the instance", async (t) => {
  const reported = [...RECORDED_MODELS, { value: 'case-false', supportsEffort: false }, { value: 'case-neither' },
    { displayName: 'A row without a value', supportsEffort: true, supportedEffortLevels: ['low'] }];
  const { instance, directory } = await openTestInstance(t, [withModels(RECORDED_MODELS), withModels(reported)]);
  const before = await listInstance(instance);
  // Control: the discovery's rows hold no such model yet.
  assert.equal(modelOption(before, 'case-false'), undefined);
  const { session, port } = await openSession(instance, directory, opening(before, {}));
  for (const catalog of [await port.listConfiguration(), await listInstance(instance)]) {
    assert.deepEqual(effortEntry(catalog, 'opus'), effortMenu(RECORDED_LEVELS));
    assert.deepEqual(effortEntry(catalog, 'case-false'), effortMenu([]));
    assert.ok(modelOption(catalog, 'case-neither'));
    assert.equal(effortEntry(catalog, 'case-neither'), undefined);
    assert.equal(optionIds(selectField(catalog, 'model')).length, RECORDED_MODELS.length + 3);
  }
  await session.close({ reason: 'shutdown' });
});

test('a selection kept only because the session holds it carries no menu, even when it resolves to a listed row', async (t) => {
  const { instance, directory } = await openTestInstance(t, [withModels(RECORDED_MODELS), withModels(RECORDED_MODELS)]);
  const { session, port } = await openSession(instance, directory, opening(await listInstance(instance), { model: 'claude-opus-5-5' }));
  const catalog = await port.listConfiguration();
  // Witness: a listed model carries its menu.
  assert.deepEqual(effortEntry(catalog, 'opus'), effortMenu(RECORDED_LEVELS));
  assert.equal(selectField(catalog, 'model').currentValue, 'claude-opus-5-5');
  assert.equal(effortEntry(catalog, 'claude-opus-5-5'), undefined);
  // Control: with no menu on the current model there is nothing for the list-time check to compare.
  assert.equal(findConfigurationDependentOptionsIssue(catalog), undefined);
  await session.close({ reason: 'shutdown' });
});
