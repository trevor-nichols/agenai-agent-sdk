// ------------------------------------------------------------------------------------------------
//                controlReceipt.ts - Offline checks for one Cursor Local agent and primary run
// ------------------------------------------------------------------------------------------------

import { parseControlReceipt, type ControlFieldSpec, type ControlReceiptSchema } from '@agen-ai/provider-kit';
import {
  cursorControlFields, cursorControlSettingSources, cursorControlTools, isConcreteCursorModel, isCursorControlIdentifier,
  type CursorControlField, type CursorControlReceipt,
} from './controlTypes.js';
import { selectionReader, type CursorSelectionModel } from './runSelectionFields.js';

function model(value: unknown): value is CursorSelectionModel {
  try {
    const entry = selectionReader().model(value, 'wire');
    return isCursorControlIdentifier(entry.id, 'model') && (!entry.params || entry.params.every(pair =>
      isCursorControlIdentifier(pair.id) && isCursorControlIdentifier(pair.value)));
  } catch { return false; }
}

/** Parameter order is significant on the write. Readbacks identify parameters by their unique IDs. */
export function equalCursorParameters(left: CursorSelectionModel['params'], right: CursorSelectionModel['params']): boolean {
  if (!left || !right) return left === right;
  if (left.length !== right.length) return false;
  const values = new Map(left.map(({ id, value }) => [id, value]));
  return right.every(({ id, value }) => values.get(id) === value);
}

export function matchesCursorModel(expected: unknown, observed: unknown): boolean {
  return model(expected) && model(observed) && expected.id === observed.id && expected.maxMode === observed.maxMode
    && equalCursorParameters(expected.params, observed.params);
}

function names(value: unknown, allowed: readonly string[]): value is string[] {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(name => allowed.includes(name));
}

type Inventory = { names: string[]; partial: boolean };
export const cursorInventoryLimit = 4;
function inventory(value: unknown): value is Inventory {
  return !!value && typeof value === 'object' && 'names' in value && 'partial' in value
    && Object.keys(value).length === 2 && typeof value.partial === 'boolean' && names(value.names, cursorControlTools);
}

export function differentCursorTools(left: readonly string[], right: readonly string[]) {
  return left.length !== right.length || left.some(name => !right.includes(name));
}

const tools = (value: unknown) => names(value, cursorControlTools);
const flag = (value: unknown) => typeof value === 'boolean';

function setting(
  name: keyof typeof cursorControlFields, destination: string, accepts: ControlFieldSpec['accepts'],
): ControlFieldSpec {
  return { ...cursorControlFields[name], destinations: [destination], sources: [], accepts };
}

const fields = {
  model: {
    ...setting('model', 'AgentOptions.model', model), matches: matchesCursorModel,
    sources: ['agent.model', 'Run.model', 'RunResult.model', 'system/init.model'],
  },
  tools: setting('tools', 'AgentOptions.tools', tools),
  disallowedTools: setting('disallowedTools', 'AgentOptions.disallowedTools', tools),
  settingSources: setting('settingSources', 'AgentOptions.local.settingSources', value => names(value, cursorControlSettingSources)),
  sandboxEnabled: setting('sandboxEnabled', 'AgentOptions.local.sandboxOptions.enabled', flag),
  autoReview: setting('autoReview', 'AgentOptions.local.autoReview', flag),
  enableAgentRetries: setting('enableAgentRetries', 'AgentOptions.local.enableAgentRetries', flag),
  mode: setting('mode', 'agent.send.mode', value => value === 'agent' || value === 'plan'),
  // An init list can establish neither filter application nor a complete post-filter inventory.
  toolInventory: {
    scope: 'run', earliest: 'during_run', destinations: [], sources: ['system/init.tools'], accepts: inventory,
  },
} satisfies Record<CursorControlField, ControlFieldSpec>;

function validWrite(field: CursorControlField, selected: unknown, value: unknown) {
  if (field === 'toolInventory' || value === undefined) return false;
  if (field === 'model') {
    return model(selected) && model(value) && matchesCursorModel(selected, value)
      && (!selected.params || selected.params.every(({ id }, index) => id === value.params?.[index]?.id));
  }
  const expected = selected ?? (field === 'mode' ? 'agent' : field === 'settingSources' ? cursorControlSettingSources : undefined);
  return Array.isArray(expected) ? Array.isArray(value) && expected.length === value.length
    && expected.every((item, index) => item === value[index]) : expected === value;
}

function valid(receipt: CursorControlReceipt): boolean {
  if (!receipt.launchId) return receipt.send === 'refused';
  if (receipt.runtime?.route !== 'api_key' && receipt.runtime?.route !== 'harness_login') return false;
  if (receipt.ids.turnId || receipt.ids.sessionId?.startsWith('bc-')) return false;
  const selected = new Map(receipt.fields.filter(entry => 'selected' in entry).map(entry => [entry.field, entry.selected]));
  const choice = selected.get('model');
  if (!model(choice) || !isConcreteCursorModel(choice.id) || selected.has('toolInventory')) return false;
  const sent = new Set<CursorControlField>();
  const surfaces = new Set<string>();
  const inventories: Inventory[] = [];
  let initConflict = false;
  let inventoryConflict = false;
  let settled = false;
  let bound = false;
  let dispatched = false;
  let refused = false;
  let correlated = false;
  for (const fact of receipt.observations) {
    if (refused && fact.kind !== 'cleanup') return false;
    // The kit validates the mode draft and then commits it atomically with dispatch.
    if (!dispatched && sent.has('mode') && fact.kind !== 'dispatch') return false;
    switch (fact.kind) {
      case 'sent':
        if (bound !== (fact.field === 'mode') || !validWrite(fact.field, selected.get(fact.field), fact.value)) return false;
        sent.add(fact.field);
        break;
      case 'bind':
        if (settled) return false;
        if (fact.ids.sessionId) {
          if (!sent.has('model') || dispatched) return false;
          if (!receipt.overflow) {
            if (!sent.has('settingSources')) return false;
            for (const field of selected.keys()) if (field !== 'mode' && !sent.has(field)) return false;
          }
          bound = true;
        }
        if (fact.ids.runId || fact.ids.requestId) {
          if (!dispatched || !fact.ids.runId || !fact.ids.requestId) return false;
          correlated = true;
        }
        break;
      case 'dispatch':
        if (!bound || !sent.has('mode')) return false;
        dispatched = true;
        break;
      case 'refuse':
        refused = true;
        break;
      case 'reported':
      case 'conflict':
        if (settled) return false;
        if (fact.source === 'agent.model') {
          if (!bound || dispatched || fact.timing !== 'before_input') return false;
        } else {
          if (!correlated) return false;
          if (fact.source === 'Run.model' || fact.source === 'RunResult.model') {
            if (initConflict || surfaces.has(fact.source) || surfaces.has('RunResult.model') || fact.kind !== 'reported') return false;
            surfaces.add(fact.source);
          }
          if (fact.source === 'system/init.model') {
            // A primary init can disprove the approved choice even if both run models were omitted.
            if (fact.kind !== 'conflict' || initConflict || inventories.length) return false;
            initConflict = true;
          }
          if (fact.field === 'toolInventory') {
            if (inventoryConflict) return false;
            if (fact.kind === 'conflict') {
              if (!receipt.overflow && !inventories.some(entry => differentCursorTools(inventories[0]!.names, entry.names))) return false;
              inventoryConflict = true;
            } else {
              const item = fact.value;
              if (!inventory(item) || inventories.length >= cursorInventoryLimit
                || inventories.some(entry => entry.partial === item.partial && !differentCursorTools(entry.names, item.names))) return false;
              inventories.push(item);
            }
          }
        }
        break;
      case 'settle':
        if (initConflict && !receipt.overflow && !receipt.invalidation) return false;
        if (fact.outcome === 'completed' && (!correlated || !surfaces.size)
          && !receipt.overflow && receipt.invalidation?.phase !== 'observe') return false;
        if (!receipt.overflow && !inventoryConflict && inventories.some(entry =>
          differentCursorTools(inventories[0]!.names, entry.names))) return false;
        settled = true;
        break;
      case 'used':
      case 'reroute':
      case 'retry':
      case 'child':
        return false;
    }
  }
  return true;
}

export const cursorControlSchema: ControlReceiptSchema<'cursor_sdk', CursorControlField> = {
  provider: 'cursor_sdk', fields, validate: valid,
};

/** Validate stored evidence offline. Compare the authenticated proposal and native identities separately. */
export function parseCursorControlReceipt(value: unknown): CursorControlReceipt {
  const receipt = parseControlReceipt(cursorControlSchema, value);
  // A stored snapshot cannot end inside the shared observer's private dispatch draft.
  const last = receipt.observations.at(-1);
  if (last?.kind === 'sent' && last.field === 'mode') throw new TypeError('Invalid native control receipt.');
  return receipt;
}
