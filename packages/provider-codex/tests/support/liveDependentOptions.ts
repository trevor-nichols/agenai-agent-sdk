// ------------------------------------------------------------------------------------------------
//                liveDependentOptions.ts - Count and validate the dependent options in a live catalog
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { safeParseAgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import { findConfigurationDependentOptionsIssue } from '@agen-ai/agent-runtime/testing';

import {
  CODEX_DEFAULT_OPTION_ID, CODEX_MODEL_CONFIGURATION_KEY, CODEX_REASONING_EFFORT_CONFIGURATION_KEY,
} from '../../src/node/configurationOptions.js';

export function assertLiveDependentOptions(t: Pick<TestContext, 'diagnostic'>, input: unknown): void {
  const parsed = safeParseAgentConfigurationCatalog(input);
  const catalog = parsed.success ? parsed.data : undefined;
  const model = catalog?.fields.find(({ key }) => key === CODEX_MODEL_CONFIGURATION_KEY);
  const qualifyingModelOptions = model?.fieldKind === 'single_select'
    ? model.options.filter(({ optionId, dependentOptions }) => optionId !== CODEX_DEFAULT_OPTION_ID
      && dependentOptions?.some(({ fieldKey }) => fieldKey === CODEX_REASONING_EFFORT_CONFIGURATION_KEY)).length
    : 0;
  const validated = catalog !== undefined && findConfigurationDependentOptionsIssue(catalog) === undefined;
  t.diagnostic(`dependent options catalog: ${JSON.stringify({ ran: true, validated, qualifyingModelOptions })}`);
  assert.ok(parsed.success, 'The configuration catalog must parse with the Agent Protocol.');
  assert.ok(validated, 'The configuration catalog must satisfy dependent option conformance.');
}
