// ------------------------------------------------------------------------------------------------
//                dependentOptionsSelection.test.ts - Mid-session selections under dependent options
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  safeParseAgentConfigurationCatalog,
  safeParseAgentConfigurationSelectionFor,
} from '../src/public/index.js';
import {
  catalogRevision,
  dependentCatalog,
  fieldRevisions,
  withoutDependentOptions,
} from './dependentOptions.fixture.js';

const flatEfforts = ['harness-default', 'high', 'low', 'medium', 'ultra'];
const annotated = dependentCatalog({ flatEfforts });
const unannotated = withoutDependentOptions(annotated);

function selectEffort(catalog: unknown, optionId: string) {
  return safeParseAgentConfigurationSelectionFor(catalog, {
    key: 'reasoning_effort',
    expectedCatalogRevision: catalogRevision,
    expectedFieldRevision: fieldRevisions.reasoning_effort,
    value: { fieldKind: 'single_select', optionId },
  });
}
const optionIssue = (message: string) =>
  [{ code: 'custom', path: ['value', 'optionId'], message }];

test('control: an unannotated catalog accepts a noncurrent value its flat list offers', () => {
  assert.equal(safeParseAgentConfigurationCatalog(unannotated).success, true);
  assert.equal(selectEffort(unannotated, 'ultra').success, true);
});

test("an annotated catalog refuses a value the current model's entry lacks", () => {
  assert.equal(safeParseAgentConfigurationCatalog(annotated).success, true);
  const parsed = selectEffort(annotated, 'ultra');
  assert.equal(parsed.success, false);
  if (!parsed.success) {
    assert.deepEqual(parsed.issues, optionIssue(
      'Configuration selection must reference an option its controlling option offers.',
    ));
  }
});

test("an option the current model's entry lists is accepted", () => {
  assert.equal(selectEffort(annotated, 'high').success, true);
});

test("the field's current value stays selectable outside the current model's entry", () => {
  const retained = dependentCatalog({ flatEfforts, effort: 'ultra' });
  assert.equal(selectEffort(retained, 'ultra').success, true);
  assert.equal(selectEffort(retained, 'medium').success, true);
});

test('a controlling option without an entry falls back to the flat list', () => {
  for (const model of ['harness-default', 'terra']) {
    assert.equal(selectEffort(dependentCatalog({ flatEfforts, model }), 'ultra').success, true, model);
  }
});

test('control: a value absent from the flat list is refused with the flat-list issue', () => {
  for (const catalog of [annotated, unannotated]) {
    const parsed = selectEffort(catalog, 'max');
    assert.equal(parsed.success, false);
    if (!parsed.success) {
      assert.deepEqual(
        parsed.issues,
        optionIssue('Configuration selection must reference an offered option.'),
      );
    }
  }
});

test('control: selecting the controlling field itself is unchanged', () => {
  const parsed = safeParseAgentConfigurationSelectionFor(annotated, {
    key: 'model',
    expectedCatalogRevision: catalogRevision,
    expectedFieldRevision: fieldRevisions.model,
    value: { fieldKind: 'single_select', optionId: 'sol' },
  });
  assert.equal(parsed.success, true);
});
