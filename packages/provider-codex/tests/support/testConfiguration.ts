// ------------------------------------------------------------------------------------------------
//                testConfiguration.ts - Codex selectable configuration fixture
// ------------------------------------------------------------------------------------------------

import {
  compareStringsByUnicodeCodePoint,
  parseAgentConfigurationRevisionId,
  type AgentConfigurationCatalog,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';

function selection(key: string, optionId: string) {
  return Object.freeze({
    key,
    fieldRevision: 1,
    value: Object.freeze({ fieldKind: 'single_select' as const, optionId }),
  });
}

/** Every catalog field, at its current value unless the application chose another option. */
export function codexCatalogConfiguration(
  catalog: AgentConfigurationCatalog,
  revision: string,
  choices: Readonly<Record<string, string>> = {},
): AgentSessionConfiguration {
  return Object.freeze({
    kind: 'selected',
    revision: parseAgentConfigurationRevisionId(revision),
    catalogRevision: catalog.revision,
    selections: Object.freeze(catalog.fields.flatMap((field) => field.fieldKind === 'single_select'
      ? [selection(field.key, choices[field.key] ?? field.currentValue)]
      : [])),
  });
}

/** Model and effort at Codex default; `native` adds or overrides keys. */
export function codexTestConfiguration(
  revision = 'codex-test-configuration-1',
  native: Readonly<Record<string, string>> = {},
): AgentSessionConfiguration {
  const selections = { model: 'codex-default', reasoning_effort: 'codex-default', ...native };
  return Object.freeze({
    kind: 'selected',
    revision: parseAgentConfigurationRevisionId(revision),
    catalogRevision: 1,
    selections: Object.freeze(Object.entries(selections).map(([key, optionId]) => selection(key, optionId))
      .sort((left, right) => compareStringsByUnicodeCodePoint(left.key, right.key))),
  });
}
