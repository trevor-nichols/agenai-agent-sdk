// ------------------------------------------------------------------------------------------------
//                dependentOptionsOpening.test.ts - Whole opening configurations against a catalog
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import * as configurationEntry from '../src/public/configuration.js';
import {
  AgentProtocolValidationError,
  parseAgentSessionConfigurationFor,
  safeParseAgentConfigurationCatalog,
  safeParseAgentConfigurationSelectionFor,
  safeParseAgentSessionConfiguration,
  safeParseAgentSessionConfigurationFor,
  type AgentConfigurationValue,
  type AgentSessionConfigurationSelection,
} from '../src/public/index.js';
import {
  catalogRevision,
  dependentCatalog,
  fieldRevisions,
  withoutDependentOptions,
} from './dependentOptions.fixture.js';

type Key = keyof typeof fieldRevisions;

const DEPENDENT = 'Configuration selection must reference an option its controlling option offers.';
const OFFERED = 'Configuration selection must reference an offered option.';
const catalog = dependentCatalog();
const option = (optionId: string) => ({ fieldKind: 'single_select', optionId }) as const;
const choice = (key: Key, value: AgentConfigurationValue) =>
  ({ key, fieldRevision: fieldRevisions[key], value });
const selected = (...selections: readonly AgentSessionConfigurationSelection[]) =>
  ({ kind: 'selected', revision: 'config:1', catalogRevision, selections }) as const;
const custom = (path: readonly (string | number)[], message: string) =>
  ({ code: 'custom', path, message });

function issuesOf(catalogInput: unknown, configurationInput: unknown) {
  const parsed = safeParseAgentSessionConfigurationFor(catalogInput, configurationInput);
  assert.equal(parsed.success, false);
  return parsed.success ? [] : parsed.issues;
}
const opens = (catalogInput: unknown, configurationInput: unknown) =>
  safeParseAgentSessionConfigurationFor(catalogInput, configurationInput).success;

test('the opening helpers are exported from the root and configuration entries', () => {
  assert.equal(configurationEntry.safeParseAgentSessionConfigurationFor, safeParseAgentSessionConfigurationFor);
  assert.equal(configurationEntry.parseAgentSessionConfigurationFor, parseAgentSessionConfigurationFor);
});

test("a pair allowed only through the chosen model's entry opens, and a pair outside it is refused", () => {
  const solUltra = selected(choice('model', option('sol')), choice('reasoning_effort', option('ultra')));
  assert.deepEqual(parseAgentSessionConfigurationFor(catalog, solUltra), solUltra);
  assert.equal(safeParseAgentConfigurationSelectionFor(catalog, {
    key: 'reasoning_effort',
    expectedCatalogRevision: catalogRevision,
    expectedFieldRevision: fieldRevisions.reasoning_effort,
    value: option('ultra'),
  }).success, false);

  const lunaUltra = selected(choice('model', option('luna')), choice('reasoning_effort', option('ultra')));
  assert.deepEqual(issuesOf(catalog, lunaUltra), [
    custom(['selections', 1, 'value', 'optionId'], DEPENDENT),
  ]);
  assert.throws(
    () => parseAgentSessionConfigurationFor(catalog, lunaUltra),
    (error: unknown) => error instanceof AgentProtocolValidationError
      && error.issues[0]?.message === DEPENDENT,
  );
  const terraUltra = selected(choice('model', option('terra')), choice('reasoning_effort', option('ultra')));
  assert.deepEqual(issuesOf(catalog, terraUltra), [
    custom(['selections', 1, 'value', 'optionId'], OFFERED),
  ]);
});

test("without the controlling field, its current option's entry applies, with no current-value exception", () => {
  assert.equal(opens(catalog, selected(choice('reasoning_effort', option('medium')))), true);
  assert.deepEqual(issuesOf(catalog, selected(choice('reasoning_effort', option('ultra')))), [
    custom(['selections', 0, 'value', 'optionId'], DEPENDENT),
  ]);
  assert.equal(opens(dependentCatalog({ model: 'sol' }), selected(choice('reasoning_effort', option('ultra')))), true);

  const retained = dependentCatalog({ effort: 'ultra', flatEfforts: ['harness-default', 'high', 'low', 'medium', 'ultra'] });
  assert.deepEqual(issuesOf(retained, selected(choice('reasoning_effort', option('ultra')))), [
    custom(['selections', 0, 'value', 'optionId'], DEPENDENT),
  ]);
  assert.equal(opens(retained, selected(choice('model', option('sol')), choice('reasoning_effort', option('ultra')))), true);
});

test('a dependent key that sorts before its controller finds the chosen controlling option', () => {
  const effortFirst = dependentCatalog({ effortKey: 'effort' });
  assert.equal(opens(effortFirst, selected(choice('effort', option('ultra')), choice('model', option('sol')))), true);
  assert.deepEqual(
    issuesOf(effortFirst, selected(choice('effort', option('ultra')), choice('model', option('luna')))),
    [custom(['selections', 0, 'value', 'optionId'], DEPENDENT)],
  );
});

test('selections in reverse key order are refused by the session configuration schema, as today', () => {
  const reversed = selected(choice('reasoning_effort', option('ultra')), choice('model', option('sol')));
  const schemaResult = safeParseAgentSessionConfiguration(reversed);
  assert.equal(schemaResult.success, false);
  assert.deepEqual(issuesOf(catalog, reversed), schemaResult.success ? [] : schemaResult.issues);
  assert.deepEqual(issuesOf(catalog, reversed), [
    custom(['selections', 1, 'key'], 'Session configuration selections must be ordered by key.'),
  ]);
});

test('an immutable field opens at its current value and is refused at another', () => {
  assert.equal(opens(catalog, selected(choice('sandbox', option('read-only')))), true);
  assert.deepEqual(issuesOf(catalog, selected(choice('sandbox', option('workspace-write')))), [
    custom(
      ['selections', 0, 'value', 'optionId'],
      'Session configuration must keep an immutable field at its current value.',
    ),
  ]);
});

test('unknown keys, stale revisions and value kinds are refused', () => {
  const temperature = { key: 'temperature', fieldRevision: 1, value: option('warm') };
  assert.deepEqual(issuesOf(catalog, selected(choice('model', option('sol')), temperature)), [
    custom(['selections', 1, 'key'], 'Session configuration must select an offered field.'),
  ]);
  assert.deepEqual(issuesOf(catalog, { ...selected(choice('model', option('sol'))), catalogRevision: 6 }), [
    custom(['catalogRevision'], 'Session configuration must target the current catalog revision.'),
  ]);
  assert.deepEqual(issuesOf(catalog, selected({ ...choice('model', option('sol')), fieldRevision: 1 })), [
    custom(['selections', 0, 'fieldRevision'], 'Session configuration must target the current field revision.'),
  ]);
  assert.deepEqual(issuesOf(catalog, selected(choice('model', { fieldKind: 'boolean', value: true }))), [
    custom(['selections', 0, 'value', 'fieldKind'], 'Configuration value kind must match the selected field.'),
  ]);
});

test('integer and text values stay within their field bounds', () => {
  assert.equal(opens(catalog, selected(choice('context_turns', { fieldKind: 'bounded_integer', value: 10 }))), true);
  assert.deepEqual(issuesOf(catalog, selected(choice('context_turns', { fieldKind: 'bounded_integer', value: 11 }))), [
    custom(['selections', 0, 'value', 'value'], 'Configuration integer is outside the field bounds.'),
  ]);
  assert.equal(opens(catalog, selected(choice('instructions', { fieldKind: 'bounded_text', value: 'x'.repeat(20) }))), true);
  assert.deepEqual(issuesOf(catalog, selected(choice('instructions', { fieldKind: 'bounded_text', value: 'x'.repeat(21) }))), [
    custom(['selections', 0, 'value', 'value'], 'Configuration text exceeds the field maximum length.'),
  ]);
});

test('a managed configuration is valid only against a catalog without fields', () => {
  const managed = { kind: 'managed', revision: 'config:1' } as const;
  assert.deepEqual(parseAgentSessionConfigurationFor({ revision: 1, fields: [] }, managed), managed);
  assert.deepEqual(issuesOf(catalog, managed), [
    custom(['kind'], 'Managed session configuration requires a catalog without fields.'),
  ]);
  assert.equal(opens({ revision: catalogRevision, fields: [] }, selected()), true);
});

test('malformed input of either argument is refused by its own schema', () => {
  const malformedCatalog = { revision: 0, fields: [] };
  const catalogResult = safeParseAgentConfigurationCatalog(malformedCatalog);
  assert.equal(catalogResult.success, false);
  assert.deepEqual(issuesOf(malformedCatalog, selected()), catalogResult.success ? [] : catalogResult.issues);

  const duplicate = selected(choice('model', option('sol')), choice('model', option('sol')));
  const configurationResult = safeParseAgentSessionConfiguration(duplicate);
  assert.equal(configurationResult.success, false);
  assert.deepEqual(issuesOf(catalog, duplicate), configurationResult.success ? [] : configurationResult.issues);
  assert.equal(opens(catalog, { ...selected(), extra: true }), false);
});

test('a V14 catalog without dependent options behaves as the per-field checks do', () => {
  const unannotated = withoutDependentOptions(catalog);
  const perField = (key: 'model' | 'reasoning_effort', optionId: string) =>
    safeParseAgentConfigurationSelectionFor(unannotated, {
      key,
      expectedCatalogRevision: catalogRevision,
      expectedFieldRevision: fieldRevisions[key],
      value: option(optionId),
    }).success;
  for (const model of ['harness-default', 'luna', 'sol', 'terra', 'mars']) {
    for (const effort of ['harness-default', 'high', 'low', 'medium', 'ultra', 'max']) {
      assert.equal(
        opens(unannotated, selected(choice('model', option(model)), choice('reasoning_effort', option(effort)))),
        perField('model', model) && perField('reasoning_effort', effort),
        `${model} ${effort}`,
      );
    }
  }
});
