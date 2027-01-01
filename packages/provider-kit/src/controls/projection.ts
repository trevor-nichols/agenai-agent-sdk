// ------------------------------------------------------------------------------------------------
//                projection.ts - One approved configuration for host and direct opens - Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_PROTOCOL_JSON_BYTES_LIMIT,
  parseAgentConfigurationCatalog,
  parseAgentSessionConfigurationFor,
  type AgentConfigurationCatalog,
  type AgentConfigurationField,
  type AgentConfigurationValue,
  type AgentSessionConfiguration,
} from '@agen-ai/agent-protocol';

import { CONTROL_MENU_BYTES, snapshotControlData } from './data.js';

function currentValue(field: AgentConfigurationField): AgentConfigurationValue {
  switch (field.fieldKind) {
    case 'single_select': return { fieldKind: field.fieldKind, optionId: field.currentValue };
    case 'boolean': return { fieldKind: field.fieldKind, value: field.currentValue };
    case 'bounded_integer': return { fieldKind: field.fieldKind, value: field.currentValue };
    case 'bounded_text': return { fieldKind: field.fieldKind, value: field.currentValue };
  }
}

/** Match standalone host opening semantics. Validate defaults together with explicit dependent choices. */
export function buildControlConfiguration(
  catalogInput: AgentConfigurationCatalog,
  choices: Readonly<Record<string, string | AgentConfigurationValue>>,
): AgentSessionConfiguration {
  const catalog = parseAgentConfigurationCatalog(snapshotControlData(catalogInput, CONTROL_MENU_BYTES));
  const values = snapshotControlData(choices, AGENT_PROTOCOL_JSON_BYTES_LIMIT);
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new TypeError('Expected control choices.');
  const chosen = new Map(Object.entries(values));
  const selections = catalog.fields.map((field) => {
    const choice = chosen.get(field.key);
    if (choice !== undefined && !field.mutable) throw new TypeError('Cannot override a fixed control field.');
    chosen.delete(field.key);
    const value = choice === undefined ? currentValue(field)
      : typeof choice === 'string' ? { fieldKind: 'single_select', optionId: choice } : choice;
    return { key: field.key, fieldRevision: field.revision, value };
  });
  if (chosen.size) throw new TypeError('Unknown control field.');
  return parseAgentSessionConfigurationFor(catalog, {
    kind: 'selected',
    revision: `configuration:${globalThis.crypto.randomUUID()}`,
    catalogRevision: catalog.revision,
    selections,
  });
}

function sameValue(expected: AgentConfigurationValue, actual: AgentConfigurationValue): boolean {
  return expected.fieldKind === 'single_select'
    ? actual.fieldKind === 'single_select' && expected.optionId === actual.optionId
    : actual.fieldKind === expected.fieldKind && Object.is(expected.value, actual.value);
}

/**
 * Keep the original catalog and revision numbers for the provider's own dispatch checks.
 * Only the enclosing configuration revision is assigned afresh by the standalone host.
 */
export function projectControlConfiguration(catalogInput: AgentConfigurationCatalog, configurationInput: AgentSessionConfiguration) {
  const catalog = parseAgentConfigurationCatalog(snapshotControlData(catalogInput, CONTROL_MENU_BYTES));
  const parse = (input: AgentSessionConfiguration) =>
    parseAgentSessionConfigurationFor(catalog, snapshotControlData(input, AGENT_PROTOCOL_JSON_BYTES_LIMIT));
  const sessionConfiguration = parse(configurationInput);
  const selections = sessionConfiguration.kind === 'selected' ? sessionConfiguration.selections : [];
  // The protocol validates uniqueness, order and membership, but permits partial selections.
  if (selections.length !== catalog.fields.length) throw new TypeError('Expected one selection per control field.');
  const configuration: Readonly<Record<string, AgentConfigurationValue>> = snapshotControlData(Object.fromEntries(
    selections.filter((_, index) => catalog.fields[index]!.mutable).map(({ key, value }) => [key, value] as const),
  ), AGENT_PROTOCOL_JSON_BYTES_LIMIT);

  // Retain the validated snapshot, including the host's own configuration revision.
  function match(input: AgentSessionConfiguration): AgentSessionConfiguration | undefined {
    try {
      const actual = parse(input);
      if (actual.kind !== sessionConfiguration.kind) return undefined;
      if (actual.kind === 'managed') return actual;
      if (actual.selections.length !== selections.length
        || !actual.selections.every(({ value }, index) => sameValue(selections[index]!.value, value))) return undefined;
      return actual;
    } catch {
      return undefined;
    }
  }

  return Object.freeze({ catalog, configuration, sessionConfiguration, match });
}
