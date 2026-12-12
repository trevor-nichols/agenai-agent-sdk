// ------------------------------------------------------------------------------------------------
//                dependentOptions.test.ts - Dependent menus are admitted whole, in order, within the caps
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH, type AgentConfigurationDependentOptions } from '@agen-ai/agent-protocol';
import { attachDependentOptions } from '../../src/index.js';
import { admitted, catalog, descriptorCount, entry, ids, selectField, singleSelect } from '../fixtures/dependentOptions.js';

type Entries = Map<string, readonly AgentConfigurationDependentOptions[]>;

const effortField = selectField('reasoning_effort', 'harness-default', ['harness-default', 'high', 'low', 'medium']);
const verbosityField = selectField('verbosity', 'harness-default', ['harness-default', 'terse']);

function fullEfforts(optionIds: readonly string[]): Entries {
  return new Map(optionIds.map((optionId) => [optionId, [entry('reasoning_effort', ids('e', 100))]]));
}

test('entries attach in canonical order, and an option without entries carries no property', () => {
  const input = catalog(selectField('model', 'm-b', ['harness-default', 'm-a', 'm-b']), effortField, verbosityField);
  const result = attachDependentOptions(input, [{
    controllingKey: 'model',
    priority: ['m-b'],
    entries: new Map([
      ['m-a', [{
        fieldKey: 'reasoning_effort',
        defaultOptionId: 'high',
        options: [{ optionId: 'ultra', label: 'Ultra', description: 'Only m-a offers it.' }, { optionId: 'high', label: 'High' }],
      }]],
      ['m-b', [entry('verbosity', ['terse', 'harness-default']), entry('reasoning_effort', ['low', 'harness-default'])]],
      ['m-unlisted', [entry('reasoning_effort', ['low'])]],
    ]),
  }]);

  const model = singleSelect(result, 'model');
  assert.deepEqual(model.options, [
    { optionId: 'harness-default', label: 'harness-default' },
    {
      optionId: 'm-a',
      label: 'm-a',
      dependentOptions: [{
        fieldKey: 'reasoning_effort',
        defaultOptionId: 'high',
        options: [{ optionId: 'high', label: 'High' }, { optionId: 'ultra', label: 'Ultra', description: 'Only m-a offers it.' }],
      }],
    },
    {
      optionId: 'm-b',
      label: 'm-b',
      dependentOptions: [entry('reasoning_effort', ['harness-default', 'low']), entry('verbosity', ['harness-default', 'terse'])],
    },
  ]);
  assert.equal(Object.hasOwn(model.options[0]!, 'dependentOptions'), false);
  assert.deepEqual(result.fields.filter(({ key }) => key !== 'model'), input.fields.filter(({ key }) => key !== 'model'));
});

test('admission visits an option\'s entries by fieldKey and continues past one that does not fit', () => {
  const fillers = ids('f', 49);
  const entries: Entries = new Map(fillers.map((optionId, index) =>
    [optionId, [entry('reasoning_effort', ids('e', index === 0 ? 99 : 100))]]));
  entries.set('x-1', [entry('verbosity', ids('v', 3)), entry('reasoning_effort', ids('e', 100))]);
  entries.set('x-2', [entry('reasoning_effort', ids('e', 100)), entry('verbosity', ids('v', 1))]);
  const input = catalog(
    selectField('model', 'harness-default', ['harness-default', ...fillers, 'x-1', 'x-2']),
    effortField,
    selectField('verbosity', 'harness-default', ['harness-default', ...ids('v', 3)]),
  );

  const result = attachDependentOptions(input, [{ controllingKey: 'model', priority: ['harness-default'], entries }]);

  const kept = admitted(result, 'model');
  assert.deepEqual(kept['x-1'], ['reasoning_effort']);
  assert.deepEqual(kept['x-2'], ['verbosity']);
  assert.deepEqual(Object.keys(kept), [...fillers, 'x-1', 'x-2']);
  assert.equal(descriptorCount(result), AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH);
});

test('an entry over 100 options is omitted, while its sibling and the next option are admitted', () => {
  const input = catalog(selectField('model', 'harness-default', ['harness-default', 'm-a', 'm-b']), effortField, verbosityField);
  const result = attachDependentOptions(input, [{
    controllingKey: 'model',
    priority: [],
    entries: new Map([
      ['m-a', [entry('reasoning_effort', ids('e', 101)), entry('verbosity', ['harness-default', 'terse'])]],
      ['m-b', [entry('reasoning_effort', ids('e', 100))]],
    ]),
  }]);

  assert.deepEqual(admitted(result, 'model'), { 'm-a': ['verbosity'], 'm-b': ['reasoning_effort'] });
});

test('priority options are admitted first, in their order, when they alone exceed the budget', () => {
  const models = ids('m', 60);
  const priority = models.slice(9).reverse();
  const input = catalog(
    selectField('model', 'm-059', ['harness-default', ...models]),
    selectField('reasoning_effort', 'e-000', ids('e', 100)),
  );

  const result = attachDependentOptions(input, [{ controllingKey: 'model', priority, entries: fullEfforts(models) }]);

  assert.equal(priority.length, 51);
  assert.deepEqual(Object.keys(admitted(result, 'model')), models.slice(10));
  assert.equal(descriptorCount(result), AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH);
});

test('a priority list longer than the current option admits its retained options before option order', () => {
  const ordinary = ids('a', 48);
  const input = catalog(
    selectField('model', 'z-current', ['harness-default', ...ordinary, 'x-recent', 'y-favorite', 'z-current']),
    selectField('reasoning_effort', 'e-000', ids('e', 100)),
  );
  const priority = ['z-current', 'unlisted', 'y-favorite', 'x-recent', 'z-current'];

  const result = attachDependentOptions(input, [{
    controllingKey: 'model',
    priority,
    entries: fullEfforts([...ordinary, 'x-recent', 'y-favorite', 'z-current']),
  }]);

  assert.deepEqual(Object.keys(admitted(result, 'model')), [...ordinary.slice(0, 47), 'x-recent', 'y-favorite', 'z-current']);
});

test('a second controlling field shares the budget, visited in catalog field order', () => {
  const models = ids('m', 50);
  const modelEntries: Entries = new Map(models.map((optionId, index) =>
    [optionId, [entry('reasoning_effort', ids('e', index === 0 ? 90 : 100))]]));
  const input = catalog(
    selectField('model', 'harness-default', ['harness-default', ...models]),
    selectField('profile', 'harness-default', ['harness-default', 'p-a', 'p-b']),
    effortField,
    selectField('speed', 'harness-default', ['harness-default', ...ids('s', 20)]),
  );

  const result = attachDependentOptions(input, [
    {
      controllingKey: 'profile',
      priority: [],
      entries: new Map([['p-a', [entry('speed', ids('s', 20))]], ['p-b', [entry('speed', ids('s', 10))]]]),
    },
    { controllingKey: 'model', priority: [], entries: modelEntries },
  ]);

  assert.deepEqual(Object.keys(admitted(result, 'model')), models);
  assert.deepEqual(admitted(result, 'profile'), { 'p-b': ['speed'] });
  assert.equal(descriptorCount(result), AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH);
});

test('a later call admits within what the entries it keeps leave of the budget', () => {
  const models = ids('m', 50);
  const input = catalog(
    selectField('model', 'harness-default', ['harness-default', ...models]),
    selectField('profile', 'harness-default', ['harness-default', 'p-a', 'p-b']),
    effortField,
    selectField('speed', 'harness-default', ['harness-default', ...ids('s', 99)]),
  );
  const withModels = attachDependentOptions(input, [{
    controllingKey: 'model',
    priority: [],
    entries: new Map(models.map((optionId, index) => [optionId, [entry('reasoning_effort', ids('e', index === 0 ? 50 : 100))]])),
  }]);
  assert.equal(descriptorCount(withModels), 4_950);

  const result = attachDependentOptions(withModels, [{
    controllingKey: 'profile',
    priority: [],
    entries: new Map([['p-a', [entry('speed', ids('s', 100))]], ['p-b', [entry('speed', ids('s', 50))]]]),
  }]);

  assert.deepEqual(admitted(result, 'model'), admitted(withModels, 'model'));
  assert.deepEqual(admitted(result, 'profile'), { 'p-b': ['speed'] });
  assert.equal(descriptorCount(result), AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH);
});
