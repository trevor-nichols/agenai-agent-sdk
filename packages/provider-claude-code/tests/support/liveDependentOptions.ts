// ------------------------------------------------------------------------------------------------
//                liveDependentOptions.ts - Count and validate the dependent options in a live catalog
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { safeParseAgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';

import { CLAUDE_CODE_CONFIGURATION_FIELDS as fields, CLAUDE_CODE_DEFAULT_OPTION_ID } from '../../src/index.js';

export function assertLiveDependentOptions(t: Pick<TestContext, 'diagnostic'>, input: unknown): void {
  const parsed = safeParseAgentConfigurationCatalog(input);
  const catalog = parsed.success ? parsed.data : undefined;
  const model = catalog?.fields.find(({ key }) => key === fields.model);
  const qualifyingModelOptions = model?.fieldKind === 'single_select'
    ? model.options.filter(({ optionId, dependentOptions }) => optionId !== CLAUDE_CODE_DEFAULT_OPTION_ID
      && dependentOptions?.some(({ fieldKey }) => fieldKey === fields.effort)).length
    : 0;
  const validated = catalog !== undefined && findConfigurationDependentOptionsIssue(catalog) === undefined;
  t.diagnostic(`dependent options catalog: ${JSON.stringify({ ran: true, validated, qualifyingModelOptions })}`);
  assert.ok(parsed.success, 'The configuration catalog must parse with the Agent Protocol.');
  assert.ok(validated, 'The configuration catalog must satisfy dependent option conformance.');
}
