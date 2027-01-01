// ------------------------------------------------------------------------------------------------
//                controlReceipt.ts - Replay a single Grok Build session, settings checks and ACP prompt
// ------------------------------------------------------------------------------------------------

import { parseControlReceipt, type ControlFieldSpec, type ControlReceiptSchema } from '@agen-ai/provider-kit';

import {
  grokBuildControlFields, grokBuildObservationFields, isGrokBuildControlIdentifier, isGrokBuildControlModel,
  isGrokBuildControlPermissionMode, isGrokBuildReservationId, type GrokBuildControlField, type GrokBuildControlReceipt,
} from './controlTypes.js';
import { grokBuildPromptModelSource, grokBuildPromptSource, grokBuildPromptUsageSource, isGrokBuildPromptUsage } from './promptUsage.js';

const info = '_x.ai/session/info';
const roster = '_x.ai/sessions/list';
const catalog = '_x.ai/models/list';
const updates = ['config_option_update', 'model_changed'];
const selectionHeaders = [
  info, catalog, 'session/update', '_x.ai/session/update', '_x.ai/session_notification', '_x.ai/queue/changed',
];
const reasons = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
const reservedFields = {
  reservationId: { ...grokBuildControlFields.reservationId, destinations: ['session/new._meta.sessionId'],
    sources: ['session/new', info], accepts: isGrokBuildReservationId },
  model: { ...grokBuildControlFields.model, destinations: ['session/new._meta.modelId'],
    sources: ['configOptions', ...updates, '_x.ai/models/update', ...selectionHeaders], accepts: isGrokBuildControlIdentifier },
  effort: { ...grokBuildControlFields.effort, destinations: [], sources: ['configOptions', ...updates, '_x.ai/models/update', ...selectionHeaders],
    accepts: value => isGrokBuildControlIdentifier(value) && value !== 'grok-default' && value !== 'grok-session-choice' },
  effortValue: { ...grokBuildObservationFields.effortValue, destinations: ['session/new._meta.reasoningEffort'],
    sources: [], accepts: isGrokBuildControlIdentifier },
  permissionMode: { ...grokBuildControlFields.permissionMode, destinations: ['launch.permissionMode'],
    sources: [], accepts: isGrokBuildControlPermissionMode },
  samplingModel: { ...grokBuildObservationFields.samplingModel, destinations: [], sources: [info, grokBuildPromptModelSource],
    accepts: isGrokBuildControlModel },
  resolvedModelId: { ...grokBuildObservationFields.resolvedModelId, destinations: [], sources: [info], accepts: isGrokBuildControlIdentifier },
  promptResult: { ...grokBuildObservationFields.promptResult, destinations: [], sources: [grokBuildPromptSource],
    accepts: value => typeof value === 'string' && reasons.has(value) },
  promptUsage: { ...grokBuildObservationFields.promptUsage, destinations: [], sources: [grokBuildPromptUsageSource],
    accepts: isGrokBuildPromptUsage },
} satisfies Record<Exclude<GrokBuildControlField, 'sessionIdentity'>, ControlFieldSpec>;

const fields = {
  ...reservedFields,
  model: { ...reservedFields.model, sources: [...reservedFields.model.sources, roster] },
  effort: { ...reservedFields.effort, sources: [...reservedFields.effort.sources, roster] },
  sessionIdentity: { ...grokBuildControlFields.sessionIdentity, destinations: [],
    sources: ['session/new', info, roster], accepts: value => value === 'provider-assigned' },
} satisfies Record<GrokBuildControlField, ControlFieldSpec>;

type Field = GrokBuildControlField;
type Fact = GrokBuildControlReceipt['observations'][number];
const selectable = new Set<Field>(['reservationId', 'sessionIdentity', 'model', 'effort', 'effortValue', 'permissionMode', 'samplingModel']);

function invalidPromptField(fact: Fact | undefined, samplingModel: unknown) {
  if (fact?.kind !== 'reported' && fact?.kind !== 'conflict') return;
  if (fact.source === grokBuildPromptModelSource && (fact.kind === 'conflict' || fact.value !== samplingModel)) return 'samplingModel';
  if (fact.kind === 'reported' && fact.field === 'promptUsage'
    && isGrokBuildPromptUsage(fact.value) && fact.value.kind === 'invalid') return 'promptUsage';
}

function valid(receipt: GrokBuildControlReceipt): boolean {
  if (!receipt.launchId) return receipt.send === 'refused' && receipt.observations.length === 0;
  if (receipt.runtime?.route !== 'harness-login' && receipt.runtime?.route !== 'api-key') return false;
  const selected = new Map(receipt.fields.filter(entry => 'selected' in entry).map(entry => [entry.field, entry.selected]));
  for (const field of selected.keys()) if (!selectable.has(field)) return false;
  const assigned = selected.has('sessionIdentity');
  const identity = assigned ? 'sessionIdentity' : 'reservationId';
  const excluded = assigned ? 'reservationId' : 'sessionIdentity';
  if (!selected.has(identity) || selected.has(excluded) || receipt.fields.some(entry => entry.required && entry.field === excluded)
    || !isGrokBuildControlModel(selected.get('model')) || !selected.has('samplingModel')
    || selected.has('effort') !== selected.has('effortValue')) return false;

  const sent = new Set<Field>();
  const openingSent = () => sent.has('model') && (!selected.has('effort') || sent.has('effortValue'));
  const configured = new Map<Field, unknown>();
  let awaitingEffort = false;
  let bound = false;
  let owned = false;
  let conflict = false;
  let samples = 0;
  let lastDisplay = 0;
  let superseded = false;
  let dispatched = false;
  let request = false;
  let prompt = false;
  let promptModel = false;
  let result: string | undefined;
  let usage = false;
  let invalidated = false;
  let awaitingInvalidation: Field | undefined;
  let refused = false;
  let settled = false;
  let closed = false;
  for (const fact of receipt.observations) {
    // A buffered terminal may drain after local cleanup. No native state can arrive from a closed process.
    if (closed && fact.kind !== 'settle' && fact.kind !== 'uncertain' && fact.kind !== 'invalidate') return false;
    if (refused && fact.kind !== 'cleanup') return false;
    if (bound && !owned && (fact.kind !== 'reported' || fact.field !== identity)) return false;
    if (dispatched && !prompt && fact.kind !== 'bind') return false;
    if (awaitingInvalidation) {
      if (fact.kind !== 'invalidate' || fact.reason.phase !== 'observe' || fact.reason.code !== 'mismatch'
        || fact.reason.field !== awaitingInvalidation) return false;
      awaitingInvalidation = undefined;
    }
    // A complete refresh reports the model and then its effort. A sparse model_changed may omit effort.
    if (awaitingEffort) {
      if (fact.kind !== 'reported' || fact.field !== 'effort' || fact.source !== 'config_option_update') superseded = true;
      awaitingEffort = false;
    }
    switch (fact.kind) {
      case 'sent':
        if (bound || dispatched || conflict || !selected.has(fact.field) || fact.value !== selected.get(fact.field)) return false;
        if (fact.field === 'permissionMode' ? sent.size > 0 : selected.has('permissionMode') && !sent.has('permissionMode')) return false;
        if ((fact.field === 'model' && !assigned && !sent.has('reservationId')) || (fact.field === 'effortValue' && !sent.has('model'))) return false;
        sent.add(fact.field);
        break;
      case 'bind': {
        if (Object.keys(fact.ids).length !== 1 || settled) return false;
        const { sessionId, requestId, turnId } = fact.ids;
        if (sessionId) {
          // Disposal may owe cleanup while the final ownership read is in flight.
          // The kit permanently blocks dispatch once cleanup starts.
          if (dispatched || conflict || !openingSent()) return false;
          if (assigned ? !isGrokBuildReservationId(sessionId) : sessionId !== selected.get('reservationId')) return false;
          bound = true;
        } else if (dispatched && requestId && /^agenai-grok-[1-9][0-9]{0,15}$/u.test(requestId)
          && Number.isSafeInteger(Number(requestId.slice('agenai-grok-'.length)))) request = true;
        else if (request && isGrokBuildControlIdentifier(turnId) && /^agenai-turn-.+$/u.test(turnId)) prompt = true;
        else return false;
        break;
      }
      case 'reported':
      case 'conflict': {
        if (fact.field === excluded) return false;
        if (!bound) {
          if (fact.kind !== 'conflict' || fact.field !== identity || (assigned ? !openingSent() : !sent.has('reservationId'))) return false;
          conflict = true;
          break;
        }
        if (fact.kind === 'conflict') conflict = true;
        if (fact.field === identity) {
          if (owned || dispatched || fact.source !== (assigned ? roster : info) || fact.kind !== 'reported'
            || fact.value !== selected.get(identity)) return false;
          owned = true;
        } else if (!owned) {
          return false;
        } else if (fact.source === roster) {
          if (!assigned || fact.kind !== 'conflict' || fact.timing !== 'before_input' || samples !== 1) return false;
        } else if (fact.source === 'configOptions') {
          if (dispatched || samples || configured.has(fact.field) || (fact.field === 'effort' && !configured.has('model'))) return false;
          configured.set(fact.field, fact.kind === 'reported' ? fact.value : undefined);
        } else if ((fact.field === 'model' || fact.field === 'effort') && (selectionHeaders.includes(fact.source)
          || (fact.source === '_x.ai/models/update' && fact.field === 'effort'))) {
          // Session updates can disprove the selection throughout the prompt.
          // Only the full picker and qualified setting events may confirm them.
          if (fact.kind !== 'conflict' || !configured.has('model')) return false;
          if (fact.source === catalog && (dispatched || samples !== 1)) return false;
          if (fact.source === info ? dispatched || samples === 2 : !samples) return false;
        } else if (fact.source === grokBuildPromptModelSource) {
          if (!prompt || promptModel || result !== undefined) return false;
          promptModel = true;
        } else if (fact.field === 'samplingModel') {
          if (dispatched || !configured.has('model') || ++samples > 2) return false;
        } else if (fact.field === 'resolvedModelId') {
          if (dispatched || lastDisplay === samples) return false;
          lastDisplay = samples;
        } else if (fact.field === 'promptResult') {
          if (!prompt || result !== undefined) return false;
          result = fact.kind === 'reported' ? String(fact.value) : 'unknown';
        } else if (fact.field === 'promptUsage') {
          if (!prompt || !result || usage || fact.kind !== 'reported') return false;
          usage = true;
        } else {
          if (!samples || (fact.source === '_x.ai/models/update' && fact.kind !== 'conflict')) return false;
          // The opening effort also binds inherited sessions. A later restoration cannot undo drift.
          if (!dispatched && fact.kind === 'reported') {
            if (fact.field === 'effort' && fact.value !== configured.get('effort')) superseded = true;
            if (fact.field === 'model' && fact.source === 'config_option_update') awaitingEffort = configured.has('effort');
          }
          // A refresh after the final idle read changes the revision, even if its values match.
          if (!dispatched && samples === 2) superseded = true;
        }
        // The observer invalidates immediately unless the kit already retained an earlier conflict.
        const invalid = invalidPromptField(fact, selected.get('samplingModel'));
        if (invalid && invalidated && receipt.invalidation?.phase !== 'observe') return false;
        if (!invalidated) awaitingInvalidation = invalid;
        break;
      }
      case 'dispatch':
        if (!owned || conflict || superseded || !configured.has('model') || (selected.has('effort') && !configured.has('effort'))
          || samples !== 2) return false;
        dispatched = true;
        break;
      case 'settle':
        if (fact.outcome === 'completed') {
          if (!prompt || result === 'unknown' || result === 'cancelled') return false;
          if ((!result || !usage) && !receipt.overflow && receipt.invalidation?.phase !== 'observe') return false;
        }
        settled = true;
        break;
      case 'refuse': refused = true; break;
      case 'invalidate':
        if (fact.reason.field === identity) conflict = true;
        invalidated = true;
        break;
      case 'cleanup':
        if (fact.status === 'confirmed' && sent.has(assigned ? 'model' : 'reservationId') && !owned) return false;
        closed = fact.status === 'confirmed';
        break;
      case 'used':
      case 'child':
      case 'retry':
      case 'reroute':
        return false;
    }
  }
  return true;
}

export const grokBuildControlSchema: ControlReceiptSchema<'grok_build', GrokBuildControlField> = {
  provider: 'grok_build', fields, validate: valid,
};

// The kit replays the exact sorted field inventory. Keep the original reserved-only version 1 reader offline.
const reservedSchema: ControlReceiptSchema<'grok_build', keyof typeof reservedFields> = {
  provider: 'grok_build', fields: reservedFields, validate: valid,
};

/** Check portable evidence only. Authenticate the journal and compare the approved proposal separately. */
export function parseGrokBuildControlReceipt(value: unknown): GrokBuildControlReceipt {
  const inventory: unknown = value && typeof value === 'object' && Object.getOwnPropertyDescriptor(value, 'fields')?.value;
  const receipt = Array.isArray(inventory) && inventory.length === Object.keys(reservedFields).length
    ? parseControlReceipt(reservedSchema, value) : parseControlReceipt(grokBuildControlSchema, value);
  // Session ownership and the final prompt IDs each bind synchronously. Exclude private intermediate drafts.
  if ((receipt.send === 'dispatched' && !receipt.ids.turnId)
    || (receipt.send === 'prepared' && receipt.observations.at(-1)?.kind === 'bind')) throw new TypeError('Invalid native control receipt.');
  const samplingModel = receipt.fields.find(field => field.field === 'samplingModel')?.selected;
  if (!receipt.invalidation && invalidPromptField(receipt.observations.at(-1), samplingModel)) throw new TypeError('Invalid native control receipt.');
  return receipt;
}
