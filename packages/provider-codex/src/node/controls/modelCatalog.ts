// ------------------------------------------------------------------------------------------------
//                modelCatalog.ts - Corroborate Codex picker rows with private debug models metadata
// ------------------------------------------------------------------------------------------------

import { Buffer } from 'node:buffer';
import { AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH } from '@agen-ai/agent-protocol';

import { isCodexControlIdentifier } from '../../controlReceipt.js';
import type { CodexControlModel } from '../../controlTypes.js';
import type { CodexAuthMode } from '../homeLayout.js';
import { codexRecord, type CodexJsonObject } from '../protocol.js';
import { incomplete } from './discoveryReads.js';

const maxBytes = 8 * 1024 * 1024;
const unsupported = Object.freeze({ summary: false, verbosity: false, shell: false } as const);

// JSON.parse silently keeps only the last occurrence of a key. Count member separators outside
// strings and compare with the parsed object members. This also catches escaped duplicate names
// without depending on native floating-point formatting, whitespace or object key ordering.
function members(json: string): number {
  let count = 0;
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < json.length; i++) {
    const char = json[i];
    if (quoted && char === '\\') i++;
    else if (char === '"') quoted = !quoted;
    else if (!quoted) {
      if (char === ':') count++;
      if (char === '{' || char === '[') depth++;
      if (char === '}' || char === ']') depth--;
      if (depth > 32) incomplete();
    }
  }
  return count;
}

function parseCatalog(json: string): unknown {
  if (typeof json !== 'string' || json.length > maxBytes || Buffer.byteLength(json) > maxBytes) incomplete();
  const expected = members(json);
  let count = 0;
  try {
    const result: unknown = JSON.parse(json, (_, value: unknown) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) count += Object.keys(value).length;
      if (typeof value === 'number' && !Number.isFinite(value)) incomplete();
      return value;
    });
    if (count === expected) return result;
  } catch {
    // Never forward the parser's native excerpt. Catalog rows include instructions and private text.
  }
  return incomplete();
}

function signature(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH
    && value.every(isCodexControlIdentifier) && new Set(value).size === value.length;
}

function metadata(row: CodexJsonObject) {
  const {
    visibility, supported_in_api: api, supported_reasoning_levels: levels, input_modalities: modalities,
    support_verbosity: verbosity, shell_type: shellType, supports_reasoning_summary_parameter: summary,
  } = row;
  if (visibility !== 'list' || typeof api !== 'boolean' || !signature(modalities)
    || !Array.isArray(levels) || levels.length > AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH
    || typeof verbosity !== 'boolean' || (shellType !== 'unified_exec' && shellType !== 'disabled')
    || (summary !== undefined && typeof summary !== 'boolean')) return undefined;

  const efforts = levels.map(level => codexRecord(level).effort);
  // ModelInfo -> ModelPreset maps an omitted default to the literal effort "none".
  const defaultEffort = row.default_reasoning_level === undefined ? 'none' : row.default_reasoning_level;
  if (!signature(efforts) || !isCodexControlIdentifier(defaultEffort) || !efforts.includes(defaultEffort)) return undefined;

  // Codex protocol/src/openai_models.rs defaults this parameter to true and skips serializing true.
  const support = Object.freeze({ summary: summary !== false, verbosity, shell: shellType === 'unified_exec' });
  return Object.freeze({ api, modalities: Object.freeze(modalities), efforts: Object.freeze(efforts), defaultEffort, support });
}

/** Retain only private comparison facts. Even a hidden or malformed duplicate disqualifies its slug. */
export function readCodexModelCatalog(json: string): ReadonlyMap<string, ReturnType<typeof metadata>> {
  const envelope = codexRecord(parseCatalog(json));
  const { models } = envelope;
  if (Object.keys(envelope).length !== 1 || !Array.isArray(models) || models.length > 1_000) incomplete();
  const catalog = new Map<string, ReturnType<typeof metadata>>();
  for (const entry of models) {
    const row = codexRecord(entry);
    const { slug } = row;
    if (typeof slug !== 'string' || !slug.trim()) incomplete();
    if (isCodexControlIdentifier(slug)) catalog.set(slug, catalog.has(slug) ? undefined : metadata(row));
  }
  return catalog;
}

function matches(expected: readonly string[], actual: readonly string[] | undefined): boolean {
  return expected.length === actual?.length && expected.every((value, index) => actual[index] === value);
}

/** Native preference eligibility only. Tool exposure and actual model usage require separate evidence. */
export function codexModelSupport(
  catalog: ReturnType<typeof readCodexModelCatalog> | undefined, model: CodexControlModel,
  modalities: readonly string[] | undefined, route: CodexAuthMode,
) {
  const row = catalog?.get(model.model);
  if (!row || (route !== 'chatgpt' && !(route === 'api_key' && row.api))
    || row.defaultEffort !== model.defaultReasoningEffort
    || !matches(row.efforts, model.supportedReasoningEfforts) || !matches(row.modalities, modalities)) return unsupported;
  return row.support;
}
