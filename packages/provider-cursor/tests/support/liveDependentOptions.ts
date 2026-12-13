// ------------------------------------------------------------------------------------------------
//                liveDependentOptions.ts - Count and validate the dependent options in a live catalog
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { safeParseAgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';

import { CURSOR_CONFIGURATION_FIELDS as fields, CURSOR_DEFAULT_OPTION } from '../../src/index.js';

export function assertLiveDependentOptions(t: Pick<TestContext, 'diagnostic'>, input: unknown, withAuto: boolean): void {
  const parsed = safeParseAgentConfigurationCatalog(input);
  const catalog = parsed.success ? parsed.data : undefined;
  const model = catalog?.fields.find(({ key }) => key === fields.model);
  const qualifyingModelOptions = model?.fieldKind === 'single_select'
    ? model.options.filter(({ optionId, dependentOptions }) => optionId !== CURSOR_DEFAULT_OPTION
      && dependentOptions?.some(({ fieldKey }) => fieldKey.startsWith(fields.parameterPrefix))).length
    : 0;
  const validated = catalog !== undefined && findConfigurationDependentOptionsIssue(catalog) === undefined;
  t.diagnostic(`dependent options catalog: ${JSON.stringify({ ran: true, validated, qualifyingModelOptions, withAuto })}`);
  assert.ok(parsed.success, 'The configuration catalog must parse with the Agent Protocol.');
  assert.ok(validated, 'The configuration catalog must satisfy dependent option conformance.');
}
