// ------------------------------------------------------------------------------------------------
//                variants.ts - Immutable Cursor catalog rows and exact native tuple resolution
// ------------------------------------------------------------------------------------------------

import {
  AGENT_CONFIGURATION_FIELDS_MAX_LENGTH, AGENT_CONFIGURATION_LABEL_MAX_LENGTH,
  AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH, AGENT_PROTOCOL_COLLECTION_MAX_LENGTH,
} from '@agen-ai/agent-protocol';
import { containsHostSensitiveMaterial, ControlError } from '@agen-ai/provider-kit';
import { snapshotControlData } from '@agen-ai/provider-kit/node';

import {
  cursorControlFields, cursorControlSettingSources, cursorControlTools, isConcreteCursorModel, isCursorControlIdentifier,
  type CursorControlMenu, type CursorControlModel, type CursorControlModelRow,
} from '../controlTypes.js';
import type { CursorDisplay } from './display.js';

type Exclusion = CursorControlMenu['exclusions'][number];
type Parameters = CursorControlModelRow['parameters'];
type Pairs = NonNullable<CursorControlModel['params']>;
const menuBudget = 1024 * 1024;
// Reserve the model and optional Auto-review selectors on the ordinary host.
const parameterLimit = AGENT_CONFIGURATION_FIELDS_MAX_LENGTH - 2;

function reject(reason: Exclusion['reason'] = 'incomplete'): never {
  throw new ControlError(reason, 'discover', 'model');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject();
  return value as Record<string, unknown>;
}

function array(value: unknown, limit = AGENT_PROTOCOL_COLLECTION_MAX_LENGTH): readonly unknown[] {
  if (!Array.isArray(value) || value.length > limit) reject();
  return value;
}

function unique(names: Set<string>, name: string) {
  if (names.has(name)) reject('ambiguous');
  names.add(name);
}

function catalogText(display: CursorDisplay) {
  const released = new Set<string>();
  function check(text: string) {
    if (containsHostSensitiveMaterial(text) || display.isProtectedIdentifier(text)
      || !display.unchangedNativeValue(text) || text.includes('[REDACTED]')) reject('denied');
  }
  function identifier(value: unknown, kind: 'model' | 'parameter' = 'parameter') {
    if (!isCursorControlIdentifier(value, kind)) reject();
    check(value);
    released.add(value);
    return value;
  }
  function bounded(value: unknown): value is string {
    return typeof value === 'string' && !!value && value.length <= AGENT_CONFIGURATION_LABEL_MAX_LENGTH
      && value.trim() === value && value.isWellFormed() && !/\p{Cc}/u.test(value);
  }
  function label(value: unknown) {
    if (!bounded(value)) reject();
    check(value);
    const projected = display.text('configuration.label', value, { limit: AGENT_CONFIGURATION_LABEL_MAX_LENGTH + 1 });
    if (!bounded(projected)) reject('denied');
    check(projected);
    released.add(projected);
    return projected;
  }
  function optionalLabel(value: unknown) {
    return value === undefined ? {} : { displayName: label(value) };
  }
  // A later display policy callback can teach the same guard another credential.
  return { identifier, label, optionalLabel, recheck: () => released.forEach(check) };
}

type Text = ReturnType<typeof catalogText>;

function readParameters(source: unknown, text: Text): Parameters {
  const names = new Set<string>();
  return array(source, parameterLimit).map(entry => {
    const parameter = record(entry);
    const id = text.identifier(parameter.id);
    unique(names, id);
    const options = new Set<string>();
    const values = array(parameter.values, AGENT_CONFIGURATION_OPTIONS_MAX_LENGTH).map(item => {
      const option = record(item);
      const value = text.identifier(option.value);
      unique(options, value);
      return { value, ...text.optionalLabel(option.displayName) };
    });
    if (!values.length) reject();
    return { id, ...text.optionalLabel(parameter.displayName), values };
  });
}

// A tuple's identity is independent of native pair ordering. Preserve that ordering in the public row.
function tuple(parameters: Parameters, pairs: Pairs) {
  const values = new Map(pairs.map(({ id, value }) => [id, value]));
  if (values.size !== parameters.length || values.size !== pairs.length) return undefined;
  const ordered = parameters.map(parameter => values.get(parameter.id));
  return ordered.includes(undefined) ? undefined : JSON.stringify(ordered);
}

function readVariants(source: unknown, parameters: Parameters, text: Text): CursorControlModelRow['variants'] {
  const rows = array(source);
  if (parameters.length && !rows.length) reject();
  const keys = new Set<string>();
  let hasDefault = false;
  return rows.map(entry => {
    const { params, displayName, isDefault, isMaxMode } = record(entry);
    if (isDefault !== undefined && typeof isDefault !== 'boolean') reject();
    if (isMaxMode !== undefined && typeof isMaxMode !== 'boolean') reject();
    if (isDefault && hasDefault) reject('ambiguous');
    if (isDefault) hasDefault = true;
    const pairs = array(params, parameterLimit).map(item => {
      const pair = record(item);
      const id = text.identifier(pair.id);
      const value = text.identifier(pair.value);
      const parameter = parameters.find(candidate => candidate.id === id);
      if (!parameter?.values.some(option => option.value === value)) reject();
      return { id, value };
    });
    const key = tuple(parameters, pairs);
    if (key === undefined) reject();
    // Even distinct Max markers for the same pairs are ambiguous to the native resolver.
    unique(keys, key);
    return { params: pairs, displayName: text.label(displayName),
      ...(isDefault !== undefined && { isDefault }), ...(isMaxMode !== undefined && { isMaxMode }) };
  });
}

export function readCursorControlCatalog(
  models: unknown, display: CursorDisplay, sandboxEnabled: boolean,
  runOptions?: (models: readonly CursorControlModelRow[]) => CursorControlMenu['runOptions'],
) {
  let source: unknown;
  try { source = snapshotControlData(models, menuBudget); } catch { reject(); }
  const text = catalogText(display);
  const ids = new Set<string>();
  // Cursor looks up the first matching id or alias. Check all identities before discarding any rows.
  const identities = array(source).map(entry => {
    const row = record(entry);
    const id = text.identifier(row.id, 'model');
    unique(ids, id);
    const aliases = row.aliases === undefined ? [] : array(row.aliases).map(alias => text.identifier(alias, 'model'));
    return { row, id, aliases };
  });
  if (!identities.length) reject('unknown');
  // A family alias can repeat within or across rows. It is never selectable. Keep every
  // occurrence for drift checks, but reject aliases that could redirect a canonical request.
  const routingAliases = new Set<string>();
  for (const { aliases } of identities) {
    for (const alias of aliases) {
      if (ids.has(alias)) reject('ambiguous');
      if (!isConcreteCursorModel(alias)) unique(routingAliases, alias.toLowerCase());
    }
  }
  const eligible: CursorControlModelRow[] = [];
  const exclusions: Exclusion[] = [];
  for (const { row, id, aliases } of identities) {
    if (!isConcreteCursorModel(id, aliases)) {
      exclusions.push({ field: 'model', modelId: id, reason: 'unsupported' });
      continue;
    }
    try {
      const displayName = text.label(row.displayName);
      const parameters = readParameters(row.parameters === undefined ? [] : row.parameters, text);
      const variants = readVariants(row.variants === undefined ? [] : row.variants, parameters, text);
      eligible.push({ id, aliases, displayName, parameters, variants });
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      const code = error.reason.code;
      exclusions.push({ field: 'model', modelId: id, reason: code === 'denied' || code === 'ambiguous' ? code : 'incomplete' });
    }
  }
  text.recheck();
  if (!sandboxEnabled) exclusions.push({ field: 'sandboxEnabled', reason: 'unsupported' });
  const runs = runOptions?.(eligible);
  const menu = snapshotControlData<CursorControlMenu>({
    ...(runs && { runOptions: runs }),
    version: 1, fields: cursorControlFields, models: eligible, exclusions, modes: ['agent', 'plan'],
    tools: cursorControlTools, settingSources: cursorControlSettingSources, sandboxEnabled: sandboxEnabled ? [false, true] : [false],
  }, menuBudget);
  return { source, menu };
}

/** Resolve only for private comparisons. Agent.create and the receipt retain the caller's omissions. */
export function resolveCursorVariant(menu: CursorControlMenu, model: CursorControlModel): Required<CursorControlModel> {
  const row = menu.models.find(item => item.id === model.id);
  if (!row) throw new ControlError(menu.exclusions.find(entry => entry.modelId === model.id)?.reason ?? 'unsupported', 'prepare', 'model');
  if (!isConcreteCursorModel(row.id, row.aliases)) throw new ControlError('unsupported', 'prepare', 'model');
  // Without explicit parameters only a unique advertised default can resolve a parameterized model.
  const omitted = model.params === undefined && row.parameters.length > 0;
  const key = tuple(row.parameters, model.params ?? []);
  const variant = row.variants.find(candidate => omitted ? candidate.isDefault : tuple(row.parameters, candidate.params) === key);
  if (!variant && (row.variants.length || row.parameters.length || key === undefined)) {
    throw new ControlError('unsupported', 'prepare', 'model');
  }
  if ((variant?.isMaxMode === true) !== (model.maxMode === true)) throw new ControlError('unsupported', 'prepare', 'model');
  return { id: row.id, params: variant?.params ?? [], maxMode: variant?.isMaxMode === true };
}
