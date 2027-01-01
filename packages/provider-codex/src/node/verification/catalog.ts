// ------------------------------------------------------------------------------------------------
//                catalog.ts - Complete, comparable Codex model menus - Dependencies: client, configuration catalog
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import {
  AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH,
  AGENT_PROTOCOL_ID_MAX_LENGTH,
  compareStringsByUnicodeCodePoint,
  type AgentConfigurationCatalog,
} from '@agen-ai/agent-protocol';

import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import type { CodexAppServerClient } from '../client.js';
import {
  CODEX_DEFAULT_OPTION_ID,
  CODEX_MODEL_CONFIGURATION_KEY,
  CODEX_REASONING_EFFORT_CONFIGURATION_KEY,
  createCodexConfigurationCatalog,
} from '../configurationCatalog.js';
import { withCodexDisplay, type CodexDisplay } from '../displayText.js';
import { codexEffectiveSettings, codexOptionId } from '../effectiveSettings.js';
import { readCodexPermissionProfiles } from '../permissionProfileList.js';
import { codexRecord, type CodexJsonObject, type CodexJsonValue } from '../protocol.js';

const PAGE_SIZE = AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH;
const MAX_PAGES = 100;
const MAX_ENTRIES = 1_000;
const MAX_CURSOR_LENGTH = 4_096;

function incomplete(): never {
  throw new Error('catalog_incomplete');
}

// ------------------------------------------------------------------------------------------------
//                Validate native choices before ordinary settings mapping can omit or substitute them
// ------------------------------------------------------------------------------------------------

interface NativeModel {
  readonly model: string;
  readonly picker: string;
  readonly isDefault: boolean;
  readonly defaultEffort: string;
  readonly efforts: readonly string[];
}

function choice(value: unknown, display?: CodexDisplay): string {
  const id = codexOptionId(value);
  // Protocol IDs are normally passed through verbatim, even when their labels are masked.
  if (!id || id.length > AGENT_PROTOCOL_ID_MAX_LENGTH || !id.isWellFormed()
    || id === CODEX_DEFAULT_OPTION_ID || id.includes('[REDACTED]')
    || (display?.credentials && display.credentials.replace(id) !== id)) incomplete();
  return id;
}

function readModel(row: CodexJsonObject, display: CodexDisplay) {
  const { isDefault, hidden, supportedReasoningEfforts } = row;
  if (hidden !== false || typeof isDefault !== 'boolean' || !Array.isArray(supportedReasoningEfforts)
    || supportedReasoningEfforts.length > MAX_ENTRIES) incomplete();

  const model = choice(row.model, display);
  const picker = choice(row.id, display);
  const defaultEffort = choice(row.defaultReasoningEffort, display);
  const options = new Map<string, CodexJsonObject>();
  for (const raw of supportedReasoningEfforts) {
    const entry = codexRecord(raw);
    const id = choice(entry.reasoningEffort, display);
    if (!options.has(id)) options.set(id, entry);
    if (options.size >= AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) incomplete();
  }
  if (!options.has(defaultEffort)) incomplete();
  const identity: NativeModel = {
    model, picker, isDefault, defaultEffort, efforts: [...options.keys()].sort(compareStringsByUnicodeCodePoint),
  };
  return { identity, row: { ...row, supportedReasoningEfforts: [...options.values()] } };
}

async function readModels(client: CodexAppServerClient, display: CodexDisplay, signal: AbortSignal,
  inspectModel?: (row: CodexJsonObject) => void) {
  const identities = new Map<string, NativeModel>();
  const models: NativeModel[] = [];
  const data: CodexJsonObject[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let count = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    signal.throwIfAborted();
    const { data: rows, nextCursor } = codexRecord(await client.listModels({
      modelProvider: 'openai', limit: PAGE_SIZE, includeHidden: false, cursor, signal,
    }));
    signal.throwIfAborted();
    if (!Array.isArray(rows) || rows.length > PAGE_SIZE) incomplete();
    count += rows.length;
    if (count > MAX_ENTRIES) incomplete();

    for (const raw of rows) {
      const { identity, row } = readModel(codexRecord(raw), display);
      // A controlled launch also needs the tier and runtime facts on duplicate rows.
      inspectModel?.(row);
      // A picker ID cannot also name a different dispatch model, even on a later page.
      const previous = identities.get(identity.model) ?? identities.get(identity.picker);
      if (previous) {
        if (!isDeepStrictEqual(previous, identity)) incomplete();
        continue;
      }
      identities.set(identity.picker, identity);
      identities.set(identity.model, identity);
      models.push(identity);
      data.push(row);
      if (models.length >= AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH) incomplete();
    }
    if (nextCursor === null) return { models, data };
    if (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > MAX_CURSOR_LENGTH
      || !nextCursor.isWellFormed() || nextCursor.trim() !== nextCursor || /\p{Cc}/u.test(nextCursor)
      || cursors.has(nextCursor)) incomplete();
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return incomplete();
}

// ------------------------------------------------------------------------------------------------
//                Compare all concrete choices, including the flat menu under Codex default
// ------------------------------------------------------------------------------------------------

export function verifiedCatalogDefaults(config: CodexJsonValue) {
  const { model, model_reasoning_effort: effort } = codexRecord(codexRecord(config).config);
  return {
    configuredModel: model == null ? null : choice(model),
    configuredEffort: effort == null ? null : choice(effort),
  };
}

function menuSignature(models: readonly NativeModel[], config: CodexJsonValue, profiles: readonly string[] | null): string {
  const { configuredModel, configuredEffort } = verifiedCatalogDefaults(config);
  const defaults = models.filter((entry) => entry.isDefault);
  if (defaults.length !== 1) incomplete();
  const selected = configuredModel === null ? defaults[0] : models.find((entry) => entry.model === configuredModel);
  if (!selected || configuredEffort !== null && !selected.efforts.includes(configuredEffort)) incomplete();
  const ordered = models.toSorted((a, b) => compareStringsByUnicodeCodePoint(a.model, b.model));
  return JSON.stringify({
    configuredModel, configuredEffort, defaultModel: defaults[0].model,
    pickers: ordered.map(({ picker }) => picker),
    selectable: {
      flat: selected.efforts, profiles,
      models: ordered.map(({ model, defaultEffort, efforts }) => ({ model, defaultEffort, efforts })),
    },
  });
}

function selectOptions(catalog: AgentConfigurationCatalog, key: string) {
  const field = catalog.fields.find((entry) => entry.key === key);
  if (field?.fieldKind !== 'single_select' || field.currentValue !== CODEX_DEFAULT_OPTION_ID) incomplete();
  return field.options;
}

function concreteOptions<T extends { readonly optionId: string }>(options: readonly T[]): T[] {
  const explicit = options.filter(({ optionId }) => optionId !== CODEX_DEFAULT_OPTION_ID);
  if (explicit.length !== options.length - 1) incomplete();
  return explicit.sort((a, b) => compareStringsByUnicodeCodePoint(a.optionId, b.optionId));
}

export function assertVerifiedCatalogPublication(catalog: AgentConfigurationCatalog, signature: string): void {
  const flat = concreteOptions(selectOptions(catalog, CODEX_REASONING_EFFORT_CONFIGURATION_KEY)).map(({ optionId }) => optionId);
  const models = concreteOptions(selectOptions(catalog, CODEX_MODEL_CONFIGURATION_KEY)).map(({ optionId, dependentOptions }) => {
    const entry = dependentOptions?.[0];
    if (dependentOptions?.length !== 1 || entry?.fieldKey !== CODEX_REASONING_EFFORT_CONFIGURATION_KEY) incomplete();
    const efforts = concreteOptions(entry.options).map((option) => option.optionId);
    return { model: optionId, defaultEffort: entry.defaultOptionId, efforts };
  });
  const profiles = catalog.fields.some((entry) => entry.key === 'permission_profile')
    ? concreteOptions(selectOptions(catalog, 'permission_profile')).map(({ optionId }) => optionId) : null;
  if (!isDeepStrictEqual({ flat, models, profiles }, codexRecord(JSON.parse(signature)).selectable)) incomplete();
}

/** Never substitute a flat option, implicit effort or picker alias for an explicitly offered pair. */
export function verifiedCatalogOffers(catalog: AgentConfigurationCatalog, model: string, effort: string): boolean {
  if (model === CODEX_DEFAULT_OPTION_ID || effort === CODEX_DEFAULT_OPTION_ID) return false;
  const choice = selectOptions(catalog, CODEX_MODEL_CONFIGURATION_KEY).find(({ optionId }) => optionId === model);
  const menu = choice?.dependentOptions?.find(({ fieldKey }) => fieldKey === CODEX_REASONING_EFFORT_CONFIGURATION_KEY);
  return menu?.options.some(({ optionId }) => optionId === effort) === true;
}

export async function readVerifiedCodexCatalog(
  client: CodexAppServerClient, cwd: string, config: CodexJsonValue, display: CodexDisplay, signal: AbortSignal,
  checkPrivate?: (value: unknown) => void,
  inspectModel?: (row: CodexJsonObject) => void,
): Promise<{ catalog: AgentConfigurationCatalog; effective: CodexEffectiveSettings; signature: string }> {
  try {
    const { models, data } = await readModels(client, display, signal, inspectModel);
    const profiles = await readCodexPermissionProfiles(client, cwd, signal, true);
    if (profiles === 'refused') incomplete();
    signal.throwIfAborted();
    checkPrivate?.([data, profiles, verifiedCatalogDefaults(config)]);
    const effective = codexEffectiveSettings(config, { data }, profiles, display);
    const catalog = withCodexDisplay(display, () => createCodexConfigurationCatalog({ effective }));
    let profileIds: string[] | null = null;
    if (profiles !== 'unoffered') {
      const eligibility = new Map<string, boolean>();
      for (const raw of profiles) {
        const row = codexRecord(raw);
        if (typeof row.allowed !== 'boolean') incomplete();
        const id = choice(row.id, display);
        if (eligibility.has(id) && eligibility.get(id) !== row.allowed) incomplete();
        eligibility.set(id, row.allowed);
      }
      profileIds = [...eligibility].filter(([, enabled]) => enabled).map(([id]) => id).sort(compareStringsByUnicodeCodePoint);
    }
    const signature = menuSignature(models, config, profileIds);
    assertVerifiedCatalogPublication(catalog, signature);
    signal.throwIfAborted();
    return { catalog, signature, effective };
  } catch {
    signal.throwIfAborted();
    return incomplete();
  }
}
