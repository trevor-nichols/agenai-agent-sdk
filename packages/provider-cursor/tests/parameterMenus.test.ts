// ------------------------------------------------------------------------------------------------
//                parameterMenus.test.ts - Each catalog model's own parameter menus and defaults
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';
import { collect, sessionInput, turn } from './support.js';
import { assertLiveDependentOptions } from './support/liveDependentOptions.js';
import {
  admits, catalogModels, cursorWith, menu, menus, optionIds, opening, PARAMETER_FIELDS, selectField, SENTINEL,
} from './support/parameterMenus.js';

const option = (optionId: string, label = optionId) => ({ optionId, label });

test("live catalog witness counts the catalog's models once across parameter menus, including zero", async (t) => {
  const { catalog } = await cursorWith(t, catalogModels());
  const withoutMenus = await cursorWith(t, catalogModels().filter(({ id, parameters }) => id !== 'default' && parameters === undefined));
  const reports: string[] = [];
  const reporter = { diagnostic: (message: string) => { reports.push(message); } };
  assertLiveDependentOptions(reporter, catalog, true);
  assertLiveDependentOptions(reporter, withoutMenus.catalog, false);
  assert.deepEqual(reports, [
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":8,"withAuto":true}',
    'dependent options catalog: {"ran":true,"validated":true,"qualifyingModelOptions":0,"withAuto":false}',
  ]);
});

test('Lumen 3.2, Lumen 2.8 and Quill 4.1 each carry their own menus and advertised defaults', async (t) => {
  const { catalog } = await cursorWith(t, catalogModels());
  const none = (parameter: string) => ({ fieldKey: `model-param.${parameter}`, options: [SENTINEL] });
  assert.deepEqual(menus(catalog, 'lumen-3-2'), [
    { fieldKey: 'model-param.context', defaultOptionId: '1m', options: [option('1m', '1M'), option('300k', '300K'), SENTINEL] },
    { fieldKey: 'model-param.effort', defaultOptionId: 'medium', options: [SENTINEL, option('high', 'High'), option('low', 'Low'),
      option('max', 'Max'), option('medium', 'Medium'), option('xhigh', 'Extra high')] },
    { fieldKey: 'model-param.fast', defaultOptionId: 'false', options: [SENTINEL, option('false'), option('true', 'Fast')] },
    none('reasoning'), none('reasoning_effort'), none('thinking'),
  ]);
  assert.deepEqual(menus(catalog, 'lumen-2-8'), [
    { fieldKey: 'model-param.context', defaultOptionId: '1m', options: [option('1m', '1M'), option('200k', '200K'), SENTINEL] },
    { fieldKey: 'model-param.effort', defaultOptionId: 'high', options: [SENTINEL, option('high', 'High'), option('low', 'Low'),
      option('max', 'Max'), option('medium', 'Medium')] },
    none('fast'), none('reasoning'), none('reasoning_effort'),
    { fieldKey: 'model-param.thinking', defaultOptionId: 'true', options: [SENTINEL, option('false'), option('true')] },
  ]);
  assert.deepEqual(menus(catalog, 'quill-4.1'), [
    { fieldKey: 'model-param.context', defaultOptionId: '1m', options: [option('1m', '1M'), option('272k', '272K'), SENTINEL] },
    none('effort'),
    { fieldKey: 'model-param.fast', defaultOptionId: 'false', options: [SENTINEL, option('false'), option('true', 'Fast')] },
    { fieldKey: 'model-param.reasoning', defaultOptionId: 'medium', options: [SENTINEL, option('extra-high', 'Extra high'),
      option('high', 'High'), option('low', 'Low'), option('medium', 'Medium'), option('none', 'None')] },
    none('reasoning_effort'), none('thinking'),
  ]);
  // Lumen 2.5's well-formed list names only thinking, so it is known to offer no effort.
  assert.deepEqual(menu(catalog, 'lumen-2-5', 'effort'), { fieldKey: 'model-param.effort', options: [SENTINEL] });
  assert.deepEqual(menu(catalog, 'lumen-2-5', 'thinking'), {
    fieldKey: 'model-param.thinking', defaultOptionId: 'true', options: [SENTINEL, option('false'), option('true')],
  });
});

test('the synthetic catalog carries 48 menus with 99 options on 8 models across 6 parameter fields', async (t) => {
  const { catalog } = await cursorWith(t, catalogModels());
  // Control: the instance's parameter fields still offer the union of every model's values.
  assert.deepEqual(catalog.fields.map(({ key }) => key), ['auto-review', 'model', ...PARAMETER_FIELDS]);
  assert.deepEqual(optionIds(selectField(catalog, 'model-param.effort')),
    ['cursor-default', 'high', 'low', 'max', 'medium', 'minimal', 'xhigh']);
  const models = selectField(catalog, 'model').options;
  const carrying = models.filter(({ dependentOptions }) => dependentOptions !== undefined);
  const entries = carrying.flatMap(({ dependentOptions }) => dependentOptions ?? []);
  const sizes = entries.map(({ options }) => options.length);
  assert.equal(models.length, 11);
  assert.equal(carrying.length, 8);
  assert.equal(entries.length, 48);
  assert.equal(sizes.reduce((sum, size) => sum + size, 0), 99);
  assert.equal(Math.max(...sizes), 7);
  assert(carrying.every(({ dependentOptions }) => dependentOptions?.map(({ fieldKey }) => fieldKey).join() === PARAMETER_FIELDS.join()));
  // The two explicit rows without a parameter list carry none, nor does the harness-default model.
  assert.deepEqual(models.filter(({ dependentOptions }) => dependentOptions === undefined).map(({ optionId }) => optionId),
    ['cursor-default', 'harbor-2-flash', 'harbor-3']);
});

for (const auto of [true, false]) test(`with Auto ${auto ? 'listed' : 'absent'}, the harness-default model carries no menus`, async (t) => {
  const { catalog } = await cursorWith(t, catalogModels().filter(({ id }) => auto || id !== 'default'));
  const model = selectField(catalog, 'model');
  // Controls: cursor-default stays current, has no menus, and an opening with it falls back to the flat union.
  assert.equal(model.currentValue, 'cursor-default');
  assert.equal(model.options.find(({ optionId }) => optionId === 'cursor-default')?.label, auto ? 'Cursor default (Auto)' : 'Choose a model');
  assert.equal(menus(catalog, 'cursor-default'), undefined);
  assert.equal(admits(catalog, { model: 'cursor-default', 'model-param.effort': 'xhigh' }), true);
  assert.equal(menus(catalog, 'lumen-3-2')?.length, 6);
});

test("a session opened on Lumen 3.2 offers every option of its current model's menus", async (t) => {
  // The shared conformance runner opens at cursor-default, which has no menus to compare.
  const { instance, catalog } = await cursorWith(t, catalogModels());
  const session = await instance.adapter.createSession({ ...sessionInput, configuration: opening(catalog, { model: 'lumen-3-2' }) });
  assert(session.configuration.kind === 'selectable');
  const current = await session.configuration.listConfiguration();
  assert.equal(selectField(current, 'model').currentValue, 'lumen-3-2');
  assert.deepEqual(menus(current, 'lumen-3-2')?.map(({ fieldKey }) => fieldKey), PARAMETER_FIELDS);
  assert.equal(findConfigurationDependentOptionsIssue(current), undefined);
  // Controls: the session's fields keep offering only the selected model's values.
  assert.deepEqual(optionIds(selectField(current, 'model-param.effort')), ['cursor-default', 'high', 'low', 'max', 'medium', 'xhigh']);
  assert.deepEqual(optionIds(selectField(current, 'model-param.thinking')), ['cursor-default']);
  await session.close({ reason: 'idle' });
});

test('control: a model change still clears every parameter, even one the new model also offers', async (t) => {
  const { instance, native, catalog } = await cursorWith(t, catalogModels());
  const session = await instance.adapter.createSession({ ...sessionInput,
    configuration: opening(catalog, { model: 'lumen-3-2', 'model-param.effort': 'high' }) });
  assert(session.configuration.kind === 'selectable');
  await collect(session.startTurn(turn).outputs);
  const listed = await session.configuration.listConfiguration();
  const receipt = await session.configuration.applyConfigurationSelection({ selection: { key: 'model',
    expectedCatalogRevision: listed.revision, expectedFieldRevision: selectField(listed, 'model').revision,
    value: { fieldKind: 'single_select', optionId: 'lumen-2-8' } } });
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(native.calls.create.map(({ model }) => model), [{ id: 'lumen-3-2', params: [{ id: 'effort', value: 'high' }] }]);
  assert.deepEqual(native.calls.resume.map(({ options }) => options?.model), [{ id: 'lumen-2-8' }]);
  const relisted = await session.configuration.listConfiguration();
  assert.equal(selectField(relisted, 'model-param.effort').currentValue, 'cursor-default');
  assert.ok(optionIds(selectField(relisted, 'model-param.effort')).includes('high'));
  await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:after-switch') }).outputs);
  await session.close({ reason: 'idle' });
});
