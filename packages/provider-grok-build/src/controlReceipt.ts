// ------------------------------------------------------------------------------------------------
//                controlReceipt.ts - Replay a single Grok Build session, settings checks and ACP prompt
// ------------------------------------------------------------------------------------------------

import { parseControlReceipt, type ControlFieldSpec, type ControlReceiptSpec } from '@agen-ai/provider-kit';

import {
  grokBuildControlFields, grokBuildLaunchOptions, grokBuildObservationFields, grokBuildSourceLists, hasGrokBuildLaunchConflict,
  isGrokBuildSandboxProfile, isGrokBuildAutoCompactThreshold, isGrokBuildControlIdentifier, isGrokBuildControlModel, isGrokBuildControlPermissionMode,
  isGrokBuildDenyRuleList, isGrokBuildReservationId, isGrokBuildToolList, isOriginalGrokBuildDenyRuleList, isOriginalGrokBuildToolList,
  isRevisionFiveGrokBuildDenyRuleList, isRevisionFiveGrokBuildToolList,
  type GrokBuildControlField, type GrokBuildControlReceipt, type GrokBuildLaunchOption,
} from './controlTypes.js';
import { grokBuildPromptModelSource, grokBuildPromptSource, grokBuildPromptUsageSource, isGrokBuildPromptUsage } from './promptUsage.js';

const info = '_x.ai/session/info';
const threshold = 'autoCompactThresholdPercent';
type RevisionFiveField = Exclude<GrokBuildControlField, 'tools' | 'sandboxProfile' | 'nativeSources'>;
type RevisionFourField = Exclude<RevisionFiveField, 'webSettings' | 'instructionFiles'>;
type RevisionThreeField = Exclude<RevisionFourField, 'noAutoUpdate'>;
type RevisionTwoField = Exclude<RevisionThreeField, GrokBuildLaunchOption>;
type PreviousField = Exclude<RevisionTwoField, typeof threshold>;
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
    sources: [], accepts: value => value === 'default' || value === 'auto' || value === 'bypassPermissions' },
  samplingModel: { ...grokBuildObservationFields.samplingModel, destinations: [], sources: [info, grokBuildPromptModelSource],
    accepts: isGrokBuildControlModel },
  resolvedModelId: { ...grokBuildObservationFields.resolvedModelId, destinations: [], sources: [info], accepts: isGrokBuildControlIdentifier },
  promptResult: { ...grokBuildObservationFields.promptResult, destinations: [], sources: [grokBuildPromptSource],
    accepts: value => typeof value === 'string' && reasons.has(value) },
  promptUsage: { ...grokBuildObservationFields.promptUsage, destinations: [], sources: [grokBuildPromptUsageSource],
    accepts: isGrokBuildPromptUsage },
} satisfies Record<Exclude<PreviousField, 'sessionIdentity'>, ControlFieldSpec>;

const previousFields = {
  ...reservedFields,
  model: { ...reservedFields.model, sources: [...reservedFields.model.sources, roster] },
  effort: { ...reservedFields.effort, sources: [...reservedFields.effort.sources, roster] },
  sessionIdentity: { ...grokBuildControlFields.sessionIdentity, destinations: [],
    sources: ['session/new', info, roster], accepts: value => value === 'provider-assigned' },
} satisfies Record<PreviousField, ControlFieldSpec>;

const revisionTwoFields = {
  ...previousFields,
  [threshold]: { ...grokBuildControlFields[threshold], destinations: ['session.auto_compact_threshold_percent'],
    sources: [...selectionHeaders, '_x.ai/models/update', roster], accepts: isGrokBuildAutoCompactThreshold },
} satisfies Record<RevisionTwoField, ControlFieldSpec>;

// The launch records requests only. ACP supplies no corresponding enforcement readback.
function launchField(name: GrokBuildLaunchOption | 'noAutoUpdate' | 'sandboxProfile', accepts: ControlFieldSpec['accepts'] = value => value === true): ControlFieldSpec {
  return { ...grokBuildControlFields[name], destinations: [`launch.${name}`], sources: [], accepts };
}

const revisionThreeFields = {
  ...revisionTwoFields,
  permissionMode: { ...reservedFields.permissionMode, accepts: isGrokBuildControlPermissionMode },
  disableWebSearch: launchField('disableWebSearch'),
  disableMemory: launchField('disableMemory'),
  disableSubagents: launchField('disableSubagents'),
  disablePlan: launchField('disablePlan'),
  disallowedTools: launchField('disallowedTools', isOriginalGrokBuildToolList),
  denyRules: launchField('denyRules', isOriginalGrokBuildDenyRuleList),
} satisfies Record<RevisionThreeField, ControlFieldSpec>;

const revisionFourFields = {
  ...revisionThreeFields,
  noAutoUpdate: launchField('noAutoUpdate'),
} satisfies Record<RevisionFourField, ControlFieldSpec>;

const revisionFiveFields = {
  ...revisionFourFields,
  disallowedTools: launchField('disallowedTools', isRevisionFiveGrokBuildToolList),
  denyRules: launchField('denyRules', isRevisionFiveGrokBuildDenyRuleList),
  webSettings: { ...grokBuildControlFields.webSettings, destinations: ['profile.webSettings'],
    sources: [], accepts: value => value === 'registered' },
  instructionFiles: { ...grokBuildControlFields.instructionFiles, destinations: ['paths.extra_rule_dirs'],
    sources: ['prompt_context.json'], accepts: value => value === 'registered' },
} satisfies Record<RevisionFiveField, ControlFieldSpec>;

const sourceLists: readonly string[] = Object.values(grokBuildSourceLists);
const fields = {
  ...revisionFiveFields,
  model: { ...revisionFiveFields.model, sources: [...revisionFiveFields.model.sources, ...sourceLists] },
  effort: { ...revisionFiveFields.effort, sources: [...revisionFiveFields.effort.sources, ...sourceLists] },
  [threshold]: { ...revisionFiveFields[threshold], sources: [...revisionFiveFields[threshold].sources, ...sourceLists] },
  sandboxProfile: launchField('sandboxProfile', isGrokBuildSandboxProfile),
  nativeSources: { ...grokBuildControlFields.nativeSources, destinations: ['profile.nativeSources'],
    sources: [], accepts: value => value === 'registered' },
  tools: launchField('tools', isGrokBuildToolList),
  disallowedTools: launchField('disallowedTools', isGrokBuildToolList),
  denyRules: launchField('denyRules', isGrokBuildDenyRuleList),
} satisfies Record<GrokBuildControlField, ControlFieldSpec>;

type Field = GrokBuildControlField;
type Fact = GrokBuildControlReceipt['observations'][number];
const launchOrder = ['noAutoUpdate', 'permissionMode', ...grokBuildLaunchOptions,
  'sandboxProfile', threshold, 'webSettings', 'instructionFiles', 'nativeSources'] as const;
const selectable = new Set<Field>(['reservationId', 'sessionIdentity', 'model', 'effort', 'effortValue', 'samplingModel', ...launchOrder]);

function sameWrite(value: unknown, selected: unknown) {
  return value === selected || (Array.isArray(value) && Array.isArray(selected)
    && value.length === selected.length && value.every((item, index) => item === selected[index]));
}

function invalidPromptField(fact: Fact | undefined, samplingModel: unknown) {
  if (fact?.kind !== 'reported' && fact?.kind !== 'conflict') return;
  if (fact.source === grokBuildPromptModelSource && (fact.kind === 'conflict' || fact.value !== samplingModel)) return 'samplingModel';
  if (fact.kind === 'reported' && fact.field === 'promptUsage'
    && isGrokBuildPromptUsage(fact.value) && fact.value.kind === 'invalid') return 'promptUsage';
}

/** The first context read immediately follows the owned session's successful sampling report. */
function followsSampling(events: readonly Fact[], index: number, selected: ReadonlyMap<Field, unknown>) {
  const display = events[index - 1];
  if (display?.kind === 'reported' && display.field === 'resolvedModelId') index--;
  if (selected.has(threshold)) {
    const percentage = events[--index];
    if (percentage?.kind !== 'reported' || percentage.field !== threshold || percentage.value !== selected.get(threshold)) return false;
  }
  const sample = events[index - 1];
  return sample?.kind === 'reported' && sample.field === 'samplingModel' && sample.source === info
    && sample.value === selected.get('samplingModel');
}

function valid(receipt: GrokBuildControlReceipt): boolean {
  if (!receipt.launchId) return receipt.send === 'refused' && receipt.observations.length === 0;
  if (receipt.runtime?.route !== 'harness-login' && receipt.runtime?.route !== 'api-key') return false;
  const selected = new Map(receipt.fields.filter(entry => 'selected' in entry).map(entry => [entry.field, entry.selected]));
  for (const field of selected.keys()) if (!selectable.has(field)) return false;
  if (hasGrokBuildLaunchConflict(Object.fromEntries(selected))) return false;
  const launch = launchOrder.filter(field => selected.has(field));
  const assigned = selected.has('sessionIdentity');
  const identity = assigned ? 'sessionIdentity' : 'reservationId';
  const excluded = assigned ? 'reservationId' : 'sessionIdentity';
  const checkThreshold = selected.has(threshold);
  const checkInstructions = selected.has('instructionFiles');
  if (receipt.fields.some(entry => entry.required && (entry.field === threshold || entry.field === 'instructionFiles')
    && !selected.has(entry.field))) return false;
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
  let awaitingThreshold = false;
  let thresholdBlocked = false;
  let lastDisplay = 0;
  let instructions: 'matched' | 'conflict' | undefined;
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
  for (const [index, fact] of receipt.observations.entries()) {
    // A buffered terminal may drain after local cleanup. No native state can arrive from a closed process.
    if (closed && fact.kind !== 'settle' && fact.kind !== 'uncertain' && fact.kind !== 'invalidate') return false;
    if (refused && fact.kind !== 'cleanup') return false;
    if (bound && !owned && (fact.kind !== 'reported' || fact.field !== identity)) return false;
    if (dispatched && !prompt && fact.kind !== 'bind') return false;
    // Each original session/info sample records its own percentage before any other observation.
    if (awaitingThreshold && fact.kind === 'overflow') awaitingThreshold = false;
    if (awaitingThreshold && ((fact.kind !== 'reported' && fact.kind !== 'conflict')
      || fact.field !== threshold || fact.source !== info)) return false;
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
        if (bound || dispatched || conflict || !selected.has(fact.field) || !sameWrite(fact.value, selected.get(fact.field))) return false;
        if (sent.size < launch.length && fact.field !== launch[sent.size]) return false;
        if (fact.field === 'noAutoUpdate' && index !== 0) return false;
        if ((fact.field === threshold || fact.field === 'webSettings' || fact.field === 'instructionFiles')
          && launch[index] !== fact.field) return false;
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
        } else if (fact.field === 'instructionFiles') {
          if (!checkInstructions || !sent.has(fact.field) || dispatched || instructions === 'conflict') return false;
          if (instructions === 'matched') {
            // Authority checks can disprove the opening context until dispatch. Do not publish repeat matches.
            if (fact.kind !== 'conflict') return false;
          } else if (samples !== 1 || fact.timing !== 'before_input' || invalidated || thresholdBlocked
            || configured.get('model') !== selected.get('model')
            || (selected.has('effort') && configured.get('effort') !== selected.get('effort'))
            || !followsSampling(receipt.observations, index, selected)) return false;
          instructions = fact.kind === 'reported' ? 'matched' : 'conflict';
        } else if (sourceLists.includes(fact.source)) {
          // Registry headers can disprove a choice between the two idle reads, never confirm one.
          if (!sent.has('nativeSources') || fact.kind !== 'conflict' || fact.timing !== 'before_input'
            || dispatched || samples !== 1 || (fact.field === threshold && !checkThreshold)) return false;
          if (fact.field === threshold) thresholdBlocked = true;
        } else if (fact.field === threshold) {
          if (!checkThreshold || !samples) return false;
          if (fact.source === info) {
            if (!awaitingThreshold || fact.timing !== 'before_input') return false;
            awaitingThreshold = false;
          } else {
            // Only full idle reads can confirm a percentage. Sparse native claims can disprove it.
            if (fact.kind !== 'conflict' || (fact.source === roster && !assigned)) return false;
            if ((fact.source === catalog || fact.source === roster) && (samples !== 1 || fact.timing !== 'before_input')) return false;
          }
          thresholdBlocked = fact.kind === 'conflict' || fact.value !== selected.get(threshold);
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
          if (checkThreshold && (thresholdBlocked || invalidated || fact.kind !== 'reported' || fact.timing !== 'before_input')) return false;
          awaitingThreshold = checkThreshold;
        } else if (fact.field === 'resolvedModelId') {
          if (dispatched || lastDisplay === samples || (samples === 1 && instructions)) return false;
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
          || samples !== 2 || (checkInstructions && instructions !== 'matched')) return false;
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
      case 'cancel': thresholdBlocked = true; break;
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

export const grokBuildControlSchema: ControlReceiptSpec<'grok_build', GrokBuildControlField> = {
  provider: 'grok_build', schemaRevision: 6, fields, validate: valid,
};

// The two untagged inventories differ by sessionIdentity. Revision 2 added compaction.
// All three are offline only and retain the original three permission modes.
const reservedSchema: ControlReceiptSpec<'grok_build', keyof typeof reservedFields> = {
  provider: 'grok_build', fields: reservedFields, validate: valid,
};
const previousSchema: ControlReceiptSpec<'grok_build', PreviousField> = {
  provider: 'grok_build', fields: previousFields, validate: valid,
};
const revisionTwoSchema: ControlReceiptSpec<'grok_build', RevisionTwoField> = {
  provider: 'grok_build', schemaRevision: 2, fields: revisionTwoFields, validate: valid,
};
const revisionThreeSchema: ControlReceiptSpec<'grok_build', RevisionThreeField> = {
  provider: 'grok_build', schemaRevision: 3, fields: revisionThreeFields, validate: valid,
};
const revisionFourSchema: ControlReceiptSpec<'grok_build', RevisionFourField> = {
  provider: 'grok_build', schemaRevision: 4, fields: revisionFourFields, validate: valid,
};

const revisionFiveSchema: ControlReceiptSpec<'grok_build', RevisionFiveField> = {
  provider: 'grok_build', schemaRevision: 5, fields: revisionFiveFields, validate: valid,
};

function previousInventory(value: unknown) {
  if (!value || typeof value !== 'object') return previousSchema;
  const revision = Object.getOwnPropertyDescriptor(value, 'schemaRevision');
  if (revision?.value === 5) return revisionFiveSchema;
  if (revision?.value === 4) return revisionFourSchema;
  if (revision) return revision.value === 3 ? revisionThreeSchema : revisionTwoSchema;
  const inventory: unknown = Object.getOwnPropertyDescriptor(value, 'fields')?.value;
  return Array.isArray(inventory) && inventory.length === Object.keys(reservedFields).length ? reservedSchema : previousSchema;
}

// One process launch records its entire argument list synchronously. The live
// observer builds a prefix, but an exported receipt cannot stop inside it.
function completeLaunch(receipt: GrokBuildControlReceipt) {
  const first = receipt.observations.findIndex(event => event.kind === 'sent');
  if (first < 0) return true;
  const selected = new Set(receipt.fields.filter(row => 'selected' in row).map(row => row.field));
  return launchOrder.filter(field => selected.has(field)).every((field, index) => {
    const event = receipt.observations[first + index];
    return event?.kind === 'sent' && event.field === field;
  });
}

/** Check portable evidence only. Authenticate the journal and compare the approved proposal separately. */
export function parseGrokBuildControlReceipt(value: unknown): GrokBuildControlReceipt {
  const receipt = parseControlReceipt(grokBuildControlSchema, value, previousInventory(value));
  if (receipt.schemaRevision !== undefined && receipt.schemaRevision >= 3 && !completeLaunch(receipt)) {
    throw new TypeError('Invalid native control receipt.');
  }
  const last = receipt.observations.at(-1);
  if (last?.kind === 'reported' && last.field === 'samplingModel' && last.source === info
    && receipt.fields.some(entry => entry.field === threshold && 'selected' in entry)) throw new TypeError('Invalid native control receipt.');
  // Session ownership and the final prompt IDs each bind synchronously. Exclude private intermediate drafts.
  if ((receipt.send === 'dispatched' && !receipt.ids.turnId)
    || (receipt.send === 'prepared' && last?.kind === 'bind')) throw new TypeError('Invalid native control receipt.');
  const samplingModel = receipt.fields.find(field => field.field === 'samplingModel')?.selected;
  if (!receipt.invalidation && invalidPromptField(last, samplingModel)) throw new TypeError('Invalid native control receipt.');
  return receipt;
}
