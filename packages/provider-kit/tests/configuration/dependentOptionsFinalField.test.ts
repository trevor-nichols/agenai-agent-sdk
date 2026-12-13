// ------------------------------------------------------------------------------------------------
//                dependentOptionsFinalField.test.ts - The current menu must match its final field; bad input fails
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AgentProtocolValidationError,
  type AgentConfigurationDependentOptions,
  type AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';
import { attachDependentOptions, createProviderSelectField } from '../../src/index.js';
import { admitted, catalog, entry, FIELD_BASE, ids, selectField } from '../fixtures/dependentOptions.js';

const models = selectField('model', 'm-current', ['harness-default', 'm-current', 'm-other']);
const verbosity = selectField('verbosity', 'harness-default', ['harness-default', 'terse']);

function effortField(nativeIds: readonly string[], currentValue?: string) {
  return createProviderSelectField({
    ...FIELD_BASE,
    key: 'reasoning_effort',
    label: 'Reasoning effort',
    harnessDefault: { label: 'Harness default' },
    options: nativeIds.map((optionId) => ({ optionId, label: optionId })),
    ...(currentValue === undefined ? {} : { currentValue }),
  });
}

function attach(effort: AgentSingleSelectConfigurationField, entries: Map<string, readonly AgentConfigurationDependentOptions[]>) {
  return attachDependentOptions(catalog(models, effort, verbosity), [{ controllingKey: 'model', priority: ['m-current'], entries }]);
}

test('the current option\'s entry is omitted when a union truncated at 100 drops one of its options', () => {
  const union = effortField(ids('e', 120));
  assert.equal(union.options.length, 100);
  assert.equal(union.options.some(({ optionId }) => optionId === 'e-119'), false);

  const result = attach(union, new Map([
    ['m-current', [entry('reasoning_effort', ['e-000', 'e-119', 'harness-default']), entry('verbosity', ['harness-default', 'terse'])]],
    ['m-other', [entry('reasoning_effort', ['e-119', 'harness-default'])]],
  ]));
  assert.deepEqual(admitted(result, 'model'), { 'm-current': ['verbosity'], 'm-other': ['reasoning_effort'] });

  const control = attach(union, new Map([['m-current', [entry('reasoning_effort', ['e-000', 'e-098', 'harness-default'])]]]));
  assert.deepEqual(admitted(control, 'model'), { 'm-current': ['reasoning_effort'] });
});

test('the current option\'s entry is omitted when a retained current value takes the last slot', () => {
  const retained = effortField(ids('e', 99), 'legacy');
  assert.equal(retained.options.length, 100);
  assert.equal(retained.options.some(({ optionId }) => optionId === 'e-098'), false);

  const result = attach(retained, new Map([['m-current', [entry('reasoning_effort', ['harness-default', ...ids('e', 99)])]]]));
  assert.deepEqual(admitted(result, 'model'), {});

  const fits = effortField(ids('e', 98), 'legacy');
  const control = attach(fits, new Map([['m-current', [entry('reasoning_effort', ['harness-default', ...ids('e', 98)])]]]));
  assert.deepEqual(admitted(control, 'model'), { 'm-current': ['reasoning_effort'] });
  assert.equal(control.fields.find(({ key }) => key === 'reasoning_effort')?.currentValue, 'legacy');
});

test('a reference the catalog cannot resolve fails the re-parse with the protocol\'s validation error', () => {
  const input = catalog(models, effortField(['high', 'low']), verbosity);
  const issueMessages = (error: unknown) => error instanceof AgentProtocolValidationError
    ? error.issues.map(({ message }) => message)
    : [];

  assert.throws(
    () => attachDependentOptions(input, [{
      controllingKey: 'model', priority: [], entries: new Map([['m-other', [entry('missing', ['high'])]]]),
    }]),
    (error) => issueMessages(error).includes('Dependent options must target a field of the catalog.'),
  );
  assert.throws(
    () => attachDependentOptions(input, [{
      controllingKey: 'model', priority: [], entries: new Map([['m-other', [entry('model', ['m-current'])]]]),
    }]),
    (error) => issueMessages(error).includes('Dependent options cannot target their own field.'),
  );
  assert.throws(
    () => attachDependentOptions(input, [{ controllingKey: 'absent', priority: [], entries: new Map() }]),
    { message: 'Dependent options need a single-select controlling field: absent.' },
  );
});
