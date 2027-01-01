// ------------------------------------------------------------------------------------------------
//                controlReceipt.ts - Portable evidence for the original Codex thread and first turn
// ------------------------------------------------------------------------------------------------

import { parseControlReceipt, type ControlFieldSpec, type ControlReceiptSchema } from '@agen-ai/provider-kit';

import {
  codexConfigPreferences, codexControlFields, unverifiedCodexPreferences, type CodexControlAccess,
  type CodexControlField, type CodexControlReceipt, type CodexControlTier,
} from './controlTypes.js';

const settings = 'thread/settings/updated';
const opening = 'thread/start';
const both = [opening, settings];
const snapshots = ['thread/read', 'thread/started'];

export function isCodexControlIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value !== 'codex-default' && value.length <= 160
    && /^[#\p{L}\p{N}_][\p{L}\p{N}_.:+-]*$/u.test(value);
}

function access(value: unknown): value is CodexControlAccess {
  if (!value || typeof value !== 'object' || !('kind' in value) || Object.keys(value).length !== 2) return false;
  return value.kind === 'sandbox' ? 'mode' in value && (value.mode === 'read-only' || value.mode === 'workspace-write')
    : value.kind === 'profile' && 'id' in value && (value.id === ':read-only' || value.id === ':workspace');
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
  summary: field('summary', oneOf('auto', 'concise', 'detailed', 'none'), ['turn/start.summary']),
  verbosity: preference('verbosity', oneOf('low', 'medium', 'high')),
  webSearch: preference('webSearch', oneOf('disabled', 'cached', 'indexed', 'live')),
  shellTool: preference('shellTool'), viewImage: preference('viewImage'), imageGeneration: preference('imageGeneration'),
  updatePlan: preference('updatePlan'), requestUserInput: preference('requestUserInput'),
} satisfies Record<CodexControlField, ControlFieldSpec>;

// ------------------------------------------------------------------------------------------------
//                Enforce the native write order as well as the shared receipt state machine
// ------------------------------------------------------------------------------------------------

function destinations(name: CodexControlField, value: unknown) {
  if (name !== 'access') return fields[name].destinations;
  return access(value) && value.kind === 'profile'
    ? ['thread/start.permissions', 'turn/start.permissions'] : ['thread/start.sandbox'];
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
  if (unverifiedCodexPreferences.some(field => selected.has(field))) return false;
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
    // Codex publishes its buffered native facts before yielding the terminal. Cleanup can race
    // that delivery, and the reader can still invalidate a settled receipt on a later failure.
    if (settled && fact.kind !== 'cleanup' && fact.kind !== 'invalidate') return false;
    if (fact.kind === 'bind') {
      if (fact.ids.sessionId) bound = true;
      if (fact.ids.turnId || fact.ids.requestId) {
        if (!dispatched || !fact.ids.turnId || !fact.ids.requestId) return false;
        correlated = true;
      }
    } else if (fact.kind === 'sent') {
      const value = selected.get(fact.field);
      if (value === undefined || !destinations(fact.field, value).includes(fact.destination)
        || bound !== fact.destination.startsWith('turn/start.')) return false;
      if (fact.field === 'serviceTier' && tier(value) && value.kind === 'listed'
        && tier(fact.value) && fact.value.kind === 'listed' && value.id !== fact.value.id) return false;
      sent.add(fact.destination);
    } else if (fact.kind === 'reported' || fact.kind === 'conflict') {
      if (!bound || (fact.source === opening ? dispatched || fact.timing !== 'before_input' : !correlated)) return false;
      if (fact.kind !== 'conflict' && (fact.source === 'thread/started'
        || (fact.source === 'thread/read' && fact.field === 'access'))) return false;
      if (fact.source === opening) {
        if (confirmed.has(fact.field) || sent.has('turn/start.model')) return false;
        if (fact.kind === 'reported') confirmed.add(fact.field);
      }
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
        if (fields[name].earliest === 'before_input' && !confirmed.has(name)) return false;
      }
      dispatched = true;
    }
  }
  return true;
}

export const codexControlSchema: ControlReceiptSchema<'codex', CodexControlField> = {
  provider: 'codex', fields, validate: valid,
};

/** Validate an immutable snapshot offline. Authenticate storage and compare the approved proposal independently. */
export function parseCodexControlReceipt(value: unknown): CodexControlReceipt {
  const receipt = parseControlReceipt(codexControlSchema, value);
  // The observer stages turn writes privately and publishes them together with dispatch.
  if ((receipt.send === 'prepared' || receipt.send === 'refused')
    && receipt.observations.some(fact => fact.kind === 'sent' && fact.destination.startsWith('turn/start.'))) {
    throw new TypeError('Invalid native control receipt.');
  }
  return receipt;
}
