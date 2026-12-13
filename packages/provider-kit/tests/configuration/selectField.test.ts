// ------------------------------------------------------------------------------------------------
//                selectField.test.ts - Harness defaults and current selections remain selectable
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { createProviderSelectField } from '../../src/index.js';

const field = {
  key: 'model',
  revision: 1,
  label: 'Model',
  scope: 'session',
  applicationTiming: 'next_session',
  mutable: true,
  harnessDefault: { label: 'Harness default', effectiveLabel: 'Recommended model' },
} as const;

test('configuration preserves the harness default and sorts native choices in code-point order', () => {
  const result = createProviderSelectField({
    ...field, options: [
      { optionId: 'zeta', label: 'Zeta' }, { optionId: 'Beta', label: 'Beta' }, { optionId: 'alpha', label: 'Alpha' },
      { optionId: '🧪', label: 'Experimental' }, { optionId: '\uE000', label: 'Private-use identifier' },
    ],
  });
  assert.equal(result.currentValue, 'harness-default');
  assert.deepEqual(result.options, [
    { optionId: 'Beta', label: 'Beta' },
    { optionId: 'alpha', label: 'Alpha' },
    { optionId: 'harness-default', label: 'Harness default (Recommended model)' },
    { optionId: 'zeta', label: 'Zeta' },
    { optionId: '\uE000', label: 'Private-use identifier' },
    { optionId: '🧪', label: 'Experimental' },
  ]);
});

test('a selection omitted from the native list survives option truncation', () => {
  const result = createProviderSelectField({
    ...field,
    currentValue: 'unlisted-model',
    options: Array.from({ length: AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH + 1 }, (_, index) => ({
      optionId: `option-${index}`, label: `Option ${index}`,
    })),
  });
  assert.equal(result.options.length, AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH);
  assert.equal(result.currentValue, 'unlisted-model');
  assert.deepEqual(result.options.find(({ optionId }) => optionId === 'unlisted-model'), {
    optionId: 'unlisted-model', label: 'unlisted-model',
  });
  assert.equal(result.options.filter(({ optionId }) => optionId === 'harness-default').length, 1);
});
