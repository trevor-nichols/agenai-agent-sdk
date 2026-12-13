// ------------------------------------------------------------------------------------------------
//                effortMenus.ts - Recorded model rows, their variants, and readers of each model's effort menu
// ------------------------------------------------------------------------------------------------

import {
  parseAgentConfigurationRevisionId, parseAgentSessionId, safeParseAgentSessionConfigurationFor, type AgentConfigurationCatalog,
  type AgentConfigurationDependentOptions, type AgentConfigurationSelectOption, type AgentSessionConfiguration,
  type AgentSingleSelectConfigurationField,
} from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import type { openTestInstance } from './harness.js';

export type ModelRow = Readonly<Record<string, unknown>>;
type Instance = Awaited<ReturnType<typeof openTestInstance>>['instance'];

const config = loadClaudeCodeFixture('config');
const initialization = config.events.find((event) => event.kind === 'client_result' && event.action === 'initializationResult')!;

/** Claude Code 2.1.328's five rows, `default`, `opus`, `claude-fable-5-2[1m]`, `sonnet` and `haiku`, each with all five levels. */
export const RECORDED_MODELS = (initialization.result as { models: ModelRow[] }).models;
/** The recorded levels in protocol order. */
export const RECORDED_LEVELS = ['high', 'low', 'max', 'medium', 'xhigh'] as const;

/** The recorded config session with its initialization, which both discovery and the session read, reporting `models`. */
export function withModels(models: readonly ModelRow[]): ClaudeCodeSdkFixture {
  const answer = { ...initialization, result: { ...(initialization.result as object), models } };
  return { ...config, events: config.events.map((event) => (event === initialization ? answer : event)) };
}

/** The recorded rows, with `xhigh` taken out of the levels of the rows named. */
export function withoutXhigh(...values: readonly string[]): ModelRow[] {
  return RECORDED_MODELS.map((row) => values.includes(row.value as string)
    ? { ...row, supportedEffortLevels: (row.supportedEffortLevels as string[]).filter((level) => level !== 'xhigh') } : row);
}

/** The recorded rows, with `changes` merged into the row of `value`. */
export function withRow(value: string, changes: ModelRow): ModelRow[] {
  return RECORDED_MODELS.map((row) => (row.value === value ? { ...row, ...changes } : row));
}

/** The menu a model with `levels` carries, as published without a display policy. */
export function effortMenu(levels: readonly string[]): AgentConfigurationDependentOptions {
  return { fieldKey: 'effort', options: [{ optionId: 'claude-default', label: 'Claude Code default' },
    ...levels.map((level) => ({ optionId: level, label: level }))] };
}

export function selectField(catalog: AgentConfigurationCatalog, key: string): AgentSingleSelectConfigurationField {
  const field = catalog.fields.find((entry) => entry.key === key);
  if (field?.fieldKind !== 'single_select') throw new Error(`No single-select field ${key}.`);
  return field;
}

export function modelOption(catalog: AgentConfigurationCatalog, model: string): AgentConfigurationSelectOption | undefined {
  return selectField(catalog, 'model').options.find((option) => option.optionId === model);
}

export function effortEntry(catalog: AgentConfigurationCatalog, model: string): AgentConfigurationDependentOptions | undefined {
  return modelOption(catalog, model)?.dependentOptions?.find((entry) => entry.fieldKey === 'effort');
}

export const optionIds = (field: AgentSingleSelectConfigurationField) => field.options.map((option) => option.optionId);

/** An opening choosing each `choices` value, at the catalog's revisions, in key order. */
export function opening(catalog: AgentConfigurationCatalog, choices: Readonly<Record<string, string>>): AgentSessionConfiguration {
  return {
    kind: 'selected', revision: parseAgentConfigurationRevisionId('claude-effort-opening'), catalogRevision: catalog.revision,
    selections: Object.keys(choices).sort().map((key) => ({ key, fieldRevision: selectField(catalog, key).revision,
      value: { fieldKind: 'single_select', optionId: choices[key]! } })),
  };
}

/** Whether a host that checks a whole opening against the catalog, as agent-host does, admits these choices. */
export const admits = (catalog: AgentConfigurationCatalog, choices: Readonly<Record<string, string>>) =>
  safeParseAgentSessionConfigurationFor(catalog, opening(catalog, choices)).success;

export async function listInstance(instance: Instance): Promise<AgentConfigurationCatalog> {
  return instance.configuration!.listConfiguration();
}

/** A session opened with `configuration`, and its selectable configuration port. */
export async function openSession(instance: Instance, directory: string, configuration: AgentSessionConfiguration, id = 'claude-effort-session') {
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId(id), workingDirectory: directory, configuration, onBindingCreated: () => undefined,
  });
  if (session.configuration.kind !== 'selectable') throw new Error('The session configuration is selectable.');
  return { session, port: session.configuration };
}
