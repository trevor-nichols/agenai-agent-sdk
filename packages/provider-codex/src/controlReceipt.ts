// ------------------------------------------------------------------------------------------------
//                controlReceipt.ts - Portable evidence for the original Codex thread and first turn
// ------------------------------------------------------------------------------------------------

import { containsHostSensitiveMaterial, parseControlReceipt, type ControlFieldSpec, type ControlReceiptSpec } from '@agen-ai/provider-kit';

import {
  codexConfigPreferences, codexControlFields, type CodexControlAccess,
  type CodexControlField, type CodexControlReceipt, type CodexControlSelection, type CodexControlTier,
} from './controlTypes.js';

const settings = 'thread/settings/updated';
const opening = 'thread/start';
const registry = 'experimentalFeature/list';
const featureNames = ['shellTool', 'viewImage', 'imageGeneration'] as const;
const both = [opening, settings];
const snapshots = ['thread/read', 'thread/started'];

export function isCodexControlIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value !== 'codex-default' && value.length <= 160
    && /^[#\p{L}\p{N}_][\p{L}\p{N}_.:+-]*$/u.test(value);
}

export function isCodexSummary(value: unknown): value is NonNullable<CodexControlSelection['summary']> {
  return value === 'auto' || value === 'concise' || value === 'detailed' || value === 'none';
}

export function isCodexProfileAlias(value: unknown): value is string {
  return isCodexControlIdentifier(value) && /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/u.test(value)
    && !containsHostSensitiveMaterial(value);
}

function access(value: unknown): value is CodexControlAccess {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  const size = Object.keys(value).length;
  if (value.kind === 'sandbox') return size === 2 && 'mode' in value
    && (value.mode === 'read-only' || value.mode === 'workspace-write');
  if (value.kind !== 'profile' || !('id' in value)) return false;
  if ('extends' in value) return size === 3 && isCodexProfileAlias(value.id)
    && (value.extends === ':read-only' || value.extends === ':workspace');
  return size === 2 && (value.id === ':read-only' || value.id === ':workspace');
}

function tier(value: unknown): value is CodexControlTier {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false;
  const size = Object.keys(value).length;
  return value.kind === 'standard' ? size === 1 : value.kind === 'listed' && size === 2
    && 'id' in value && isCodexControlIdentifier(value.id) && value.id !== 'default';
}

function tierMatches(selected: unknown, actual: unknown) {
  if (!tier(selected) || !tier(actual)) return false;
  if (selected.kind === 'standard') return actual.kind === 'standard';
  return actual.kind === 'listed' && (selected.id === actual.id || (selected.id === 'fast' && actual.id === 'priority'));
}

const oneOf = (...choices: string[]) => (value: unknown) => typeof value === 'string' && choices.includes(value);
const flag = (value: unknown) => typeof value === 'boolean';
const metadata = {
  ...codexControlFields,
  openingReasoningEffort: { scope: 'session', earliest: 'before_input' } as const,
};

function field(
  name: CodexControlField, accepts: ControlFieldSpec['accepts'], destinations: string[], sources: readonly string[] = [],
): ControlFieldSpec {
  return { ...metadata[name], accepts, destinations, sources };
}

function preference(name: keyof typeof codexConfigPreferences, accepts: ControlFieldSpec['accepts'] = flag) {
  return field(name, accepts, [`thread/start.config.${codexConfigPreferences[name]}`]);
}

function feature(name: typeof featureNames[number]): ControlFieldSpec {
  return { ...preference(name), sources: [registry] };
}

const fields = {
  model: field('model', isCodexControlIdentifier, ['thread/start.model', 'turn/start.model'], [...both, ...snapshots]),
  openingReasoningEffort: field('openingReasoningEffort', isCodexControlIdentifier, [], [opening]),
  reasoningEffort: field('reasoningEffort', isCodexControlIdentifier, ['turn/start.effort'], [settings, ...snapshots]),
  approvalPolicy: field('approvalPolicy', oneOf('on-request', 'never'),
    ['thread/start.approvalPolicy', 'turn/start.approvalPolicy'], both),
  approvalsReviewer: field('approvalsReviewer', oneOf('user', 'auto_review'),
    ['thread/start.approvalsReviewer', 'turn/start.approvalsReviewer'], both),
  access: field('access', access, ['thread/start.sandbox', 'thread/start.permissions', 'turn/start.permissions'],
    [...both, ...snapshots]),
  serviceTier: { ...field('serviceTier', tier, ['thread/start.serviceTier'], both), matches: tierMatches },
  collaboration: field('collaboration', oneOf('default', 'plan'), ['turn/start.collaborationMode'], [settings]),
  summary: field('summary', isCodexSummary, ['turn/start.summary'], [settings]),
  verbosity: preference('verbosity', oneOf('low', 'medium', 'high')),
  webSearch: preference('webSearch', oneOf('disabled', 'cached', 'indexed', 'live')),
  shellTool: feature('shellTool'), viewImage: feature('viewImage'), imageGeneration: feature('imageGeneration'),
  updatePlan: preference('updatePlan'), requestUserInput: preference('requestUserInput'),
} satisfies Record<CodexControlField, ControlFieldSpec>;

function unobserved(spec: ControlFieldSpec): ControlFieldSpec {
  return { ...spec, earliest: 'unavailable', sources: [] };
}

const previousFields = {
  ...fields, access: { ...fields.access, accepts: (value: unknown) => access(value) && !('extends' in value) },
  summary: unobserved(fields.summary), shellTool: unobserved(fields.shellTool),
  viewImage: unobserved(fields.viewImage), imageGeneration: unobserved(fields.imageGeneration),
};

// ------------------------------------------------------------------------------------------------
//                Enforce the native write order as well as the shared receipt state machine
// ------------------------------------------------------------------------------------------------

function destinations(name: CodexControlField, value: unknown) {
  if (name !== 'access') return fields[name].destinations;
  return access(value) && value.kind === 'profile'
    ? ['thread/start.permissions', 'turn/start.permissions'] : ['thread/start.sandbox'];
}

// The untagged inventory listed these fields even though it could never select them.
const previouslyUnavailable = ['summary', 'verbosity', 'shellTool', 'viewImage', 'updatePlan', 'requestUserInput'] as const;
const commonOrder = ['model', 'approvalPolicy', 'approvalsReviewer', 'access'] as const;
const openingOrder = [
  ...commonOrder, 'serviceTier', 'verbosity', 'webSearch', ...featureNames, 'updatePlan', 'requestUserInput',
] as const;
const turnOrder = [...commonOrder, 'reasoningEffort', 'summary', 'collaboration'] as const;

// Canonical tier aliases apply only to readback. Every native write preserves the exact selection.
function exactWrite(selected: unknown, value: unknown): boolean {
  if (access(selected) && access(value)) {
    return selected.kind === 'profile' ? value.kind === 'profile' && selected.id === value.id && selected.extends === value.extends
      : value.kind === 'sandbox' && selected.mode === value.mode;
  }
  if (tier(selected) && tier(value)) {
    return selected.kind === 'listed' ? value.kind === 'listed' && selected.id === value.id : value.kind === 'standard';
  }
  return selected === value;
}

function valid(receipt: CodexControlReceipt): boolean {
  if (!receipt.launchId) return receipt.send === 'refused';
  const { ids, runtime, observations } = receipt;
  if (runtime?.route !== 'api_key' && runtime?.route !== 'chatgpt') return false;
  if (ids.runId || (ids.turnId && ids.turnId === ids.sessionId)) return false;
  const selected = new Map(receipt.fields.filter(entry => 'selected' in entry).map(entry => [entry.field, entry.selected]));
  if (!selected.has('model') || !selected.has('reasoningEffort') || selected.has('openingReasoningEffort')
    || receipt.fields.some(entry => entry.required && entry.field === 'openingReasoningEffort')) return false;
  if (selected.has('approvalsReviewer') && selected.get('approvalPolicy') !== 'on-request') return false;
  const original = receipt.schemaRevision === undefined;
  const inventory = original ? previousFields : fields;
  if (original && previouslyUnavailable.some(field => selected.has(field))) return false;
  if (!original && runtime.route === 'api_key' && selected.get('imageGeneration') === true) return false;
  if (selected.get('collaboration') === 'plan' && selected.get('updatePlan') === true) return false;
  if (receipt.fields.some(entry => entry.required && featureNames.some(name => entry.field === name)
    && !selected.has(entry.field))) return false;
  const permission = selected.get('access');
  const thread = openingOrder.filter(name => selected.has(name));
  const turn = turnOrder.filter(name => name === 'access'
    ? access(permission) && permission.kind === 'profile' : selected.has(name));
  const features = featureNames.filter(name => selected.has(name));
  let featureReports = 0;
  let featureCheckClosed = false;
  let turnWrites = 0;
  const sent = new Set<string>();
  const confirmed = new Set<CodexControlField>();
  let bound = false;
  let dispatched = false;
  let correlated = false;
  let refused = false;
  let settled = false;
  for (const fact of observations) {
    // Opening ends on refusal. Only cleanup can still progress.
    if (refused && fact.kind !== 'cleanup') return false;
    // The kit validates each draft step before publishing the entire turn together with dispatch.
    if (!original && !dispatched && turnWrites && fact.kind !== 'sent' && fact.kind !== 'dispatch') return false;
    // Codex publishes its buffered native facts before yielding the terminal. Cleanup can race
    // that delivery, and the reader can still invalidate a settled receipt on a later failure.
    if (settled && fact.kind !== 'cleanup' && fact.kind !== 'invalidate') return false;
    if (fact.kind === 'bind') {
      if (fact.ids.sessionId) {
        if (!original && sent.size !== thread.length) return false;
        bound = true;
      }
      if (fact.ids.turnId || fact.ids.requestId) {
        if (!dispatched || !fact.ids.turnId || !fact.ids.requestId) return false;
        correlated = true;
      }
    } else if (fact.kind === 'sent') {
      const value = selected.get(fact.field);
      if (value === undefined || !destinations(fact.field, value).includes(fact.destination)
        || bound !== fact.destination.startsWith('turn/start.')) return false;
      if (!original) {
        if (fact.field !== (bound ? turn[turnWrites] : thread[sent.size]) || !exactWrite(value, fact.value)) return false;
        if (bound) turnWrites++;
      } else if (fact.field === 'serviceTier' && tier(value) && value.kind === 'listed'
        && tier(fact.value) && fact.value.kind === 'listed' && value.id !== fact.value.id) return false;
      sent.add(fact.destination);
    } else if (fact.kind === 'reported' || fact.kind === 'conflict') {
      if (!bound) return false;
      if (fact.source === registry) {
        // The thread-scoped registry follows opening verification. A second check can only disprove it.
        if (featureCheckClosed || dispatched || fact.timing !== 'before_input' || !selected.has(fact.field)
          || !commonOrder.every(name => confirmed.has(name))
          || (selected.has('serviceTier') && !confirmed.has('serviceTier'))) return false;
        if (fact.kind === 'conflict') {
          if (featureReports !== features.length || !confirmed.has(fact.field)) return false;
          featureCheckClosed = true;
        } else {
          if (fact.field !== features[featureReports]) return false;
          featureReports++;
          if (fact.value === selected.get(fact.field)) confirmed.add(fact.field);
          else featureCheckClosed = true;
        }
        continue;
      }
      if (fact.source === opening) {
        if (dispatched || featureReports || fact.timing !== 'before_input'
          || confirmed.has(fact.field) || sent.has('turn/start.model')) return false;
        if (fact.kind === 'reported') {
          confirmed.add(fact.field);
          const expected = selected.get(fact.field);
          const matches = fact.field === 'serviceTier' ? tierMatches : exactWrite;
          if (expected !== undefined && !matches(expected, fact.value)) featureCheckClosed = true;
        } else featureCheckClosed = true;
        continue;
      }
      if (!correlated) return false;
      if (fact.field === 'summary' && !selected.has('summary')) return false;
      if (fact.kind !== 'conflict' && (fact.source === 'thread/started'
        || (fact.source === 'thread/read' && fact.field === 'access'))) return false;
    } else if (fact.kind === 'retry' || fact.kind === 'reroute' || fact.kind === 'child') {
      if (!correlated) return false;
    } else if (fact.kind === 'used') {
      // Neither a settings update nor a thread snapshot establishes independent use.
      return false;
    } else if (fact.kind === 'refuse') {
      refused = true;
    } else if (fact.kind === 'settle') {
      // The primary collector binds both IDs or explicitly invalidates evidence before publishing completion.
      if (fact.outcome === 'completed' && !correlated && receipt.invalidation?.phase !== 'observe') return false;
      settled = true;
    } else if (fact.kind === 'dispatch') {
      if (!bound || !confirmed.has('access') || !confirmed.has('approvalPolicy') || !confirmed.has('approvalsReviewer')) return false;
      for (const [name, value] of selected) {
        if (!destinations(name, value).every(destination => sent.has(destination))) return false;
        if (inventory[name].earliest === 'before_input' && !confirmed.has(name)) return false;
      }
      dispatched = true;
    }
  }
  return true;
}

export const codexControlSchema: ControlReceiptSpec<'codex', CodexControlField> = {
  provider: 'codex', schemaRevision: 3, fields, validate: valid,
};

const revisionTwoSchema: ControlReceiptSpec<'codex', CodexControlField> = {
  provider: 'codex', schemaRevision: 2, fields: { ...fields, access: previousFields.access }, validate: valid,
};

const previousSchema: ControlReceiptSpec<'codex', CodexControlField> = {
  provider: 'codex', fields: previousFields, validate: valid,
};

/** Validate an immutable snapshot offline. Authenticate storage and compare the approved proposal independently. */
export function parseCodexControlReceipt(value: unknown): CodexControlReceipt {
  const revision = value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, 'schemaRevision') : undefined;
  const receipt = parseControlReceipt(codexControlSchema, value, revision?.value === 2 ? revisionTwoSchema : previousSchema);
  // The observer stages turn writes privately and publishes them together with dispatch.
  if ((receipt.send === 'prepared' || receipt.send === 'refused')
    && receipt.observations.some(fact => fact.kind === 'sent' && fact.destination.startsWith('turn/start.'))) {
    throw new TypeError('Invalid native control receipt.');
  }
  return receipt;
}
