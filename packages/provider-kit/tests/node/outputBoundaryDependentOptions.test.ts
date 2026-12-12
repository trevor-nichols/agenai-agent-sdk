// ------------------------------------------------------------------------------------------------
//                outputBoundaryDependentOptions.test.ts - Dependent menus publish as top-level options do
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentConfigurationCatalog, AgentConfigurationSelectOption } from '@agen-ai/agent-protocol';
import { attachDependentOptions } from '../../src/index.js';
import { containsProviderSensitiveText, createProviderPublicationBoundary, providerDisplayText } from '../../src/node/index.js';
import { assertNoPublishedSecret, PUBLICATION_FUZZ_SECRETS } from '../../src/testing/index.js';
import { catalog, entry, selectField, singleSelect } from '../fixtures/dependentOptions.js';

const apiKey = PUBLICATION_FUZZ_SECRETS.find(({ kind }) => kind === 'API key')!;
const describedKey = apiKey.value(0);
const refusedId = apiKey.value(1);

/** Rewrites underscores, so a string the boundary treats as display text is visibly changed. */
const spacedDisplayText = (value: string) => providerDisplayText(value)?.replaceAll('_', ' ');

function boundary(displayTextAlreadyMapped = false) {
  return createProviderPublicationBoundary({
    contains: containsProviderSensitiveText,
    displayText: spacedDisplayText,
    displayTextAlreadyMapped,
    refuse: (field) => new Error(`Unsafe publication field: ${field}`),
  });
}

function listedCatalog(description: string): AgentConfigurationCatalog {
  return attachDependentOptions(
    catalog(
      selectField('model', 'm-a', ['harness-default', 'm-a', 'm-b', 'm-c', refusedId]),
      selectField('reasoning_effort', 'harness-default', ['extra_high', 'harness-default', 'low']),
      selectField('verbosity', 'harness-default', ['harness-default', 'terse']),
    ),
    [{
      controllingKey: 'model',
      priority: ['m-a'],
      entries: new Map([
        ['m-a', [{
          fieldKey: 'reasoning_effort',
          defaultOptionId: 'extra_high',
          options: [
            { optionId: 'extra_high', label: 'extra_high', description },
            { optionId: 'harness-default', label: 'Harness default (extra_high)' },
          ],
        }]],
        ['m-b', [entry('reasoning_effort', [refusedId, 'low']), entry('verbosity', ['harness-default', 'terse'])]],
        ['m-c', [{ ...entry('reasoning_effort', [refusedId]), defaultOptionId: refusedId }]],
        [refusedId, [entry('verbosity', ['terse'])]],
      ]),
    }],
  );
}

function option(published: AgentConfigurationCatalog, key: string, optionId: string): AgentConfigurationSelectOption | undefined {
  return singleSelect(published, key).options.find((candidate) => candidate.optionId === optionId);
}

function assertRefusedEntriesDropped(published: AgentConfigurationCatalog): void {
  assert.equal(option(published, 'model', refusedId), undefined);
  assert.deepEqual(option(published, 'model', 'm-b')?.dependentOptions?.map(({ fieldKey }) => fieldKey), ['verbosity']);
  assert.equal(Object.hasOwn(option(published, 'model', 'm-c')!, 'dependentOptions'), false);
  assert.equal(JSON.stringify(published).includes(apiKey.marker), false);
}

test('dependent labels and descriptions are display text, while their identities stay exact', () => {
  const published = boundary().publishConfigurationCatalog(listedCatalog(`Routes with ${describedKey}`));

  const [menu] = option(published, 'model', 'm-a')?.dependentOptions ?? [];
  assert.equal(menu?.fieldKey, 'reasoning_effort');
  assert.equal(menu.defaultOptionId, 'extra_high');
  assert.deepEqual(menu.options.map(({ optionId }) => optionId), ['extra_high', 'harness-default']);
  assert.equal(menu.options[0]?.label, option(published, 'reasoning_effort', 'extra_high')?.label);
  assert.equal(menu.options[0]?.label, 'extra high');
  assert.equal(menu.options[1]?.label, 'Harness default (extra high)');
  assert.equal(menu.options[0]?.description, spacedDisplayText(`Routes with ${describedKey}`));
  assertNoPublishedSecret(published, apiKey);
});

test('an entry with a refused option ID or default is dropped whole, while a sibling entry survives', () => {
  const listed = listedCatalog('Deepest reasoning.');
  assert.equal(JSON.stringify(listed).includes(apiKey.marker), true);

  const published = boundary().publishConfigurationCatalog(listed);

  assertRefusedEntriesDropped(published);
  assert.deepEqual(option(published, 'model', 'm-b')?.dependentOptions, [entry('verbosity', ['harness-default', 'terse'])]);
});

test('with display text already mapped, dependent identities are checked the same way', () => {
  const published = boundary(true).publishConfigurationCatalog(listedCatalog('Routes with [redacted]'));

  assertRefusedEntriesDropped(published);
  const [menu] = option(published, 'model', 'm-a')?.dependentOptions ?? [];
  assert.equal(menu?.fieldKey, 'reasoning_effort');
  assert.equal(menu.defaultOptionId, 'extra_high');
  assert.deepEqual(menu.options.map(({ label }) => label), ['extra_high', 'Harness default (extra_high)']);
  assert.equal(menu.options[0]?.description, 'Routes with [redacted]');
});

test('a catalog whose dependent menus need no change is published as the same object', () => {
  const clean = attachDependentOptions(
    catalog(
      selectField('model', 'm-a', ['harness-default', 'm-a']),
      selectField('verbosity', 'harness-default', ['harness-default', 'terse']),
    ),
    [{ controllingKey: 'model', priority: ['m-a'], entries: new Map([['m-a', [entry('verbosity', ['harness-default', 'terse'])]]]) }],
  );
  assert.equal(boundary().publishConfigurationCatalog(clean), clean);
});
