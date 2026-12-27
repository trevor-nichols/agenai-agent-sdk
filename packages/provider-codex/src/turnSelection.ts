// ------------------------------------------------------------------------------------------------
//                turnSelection.ts - Portable Codex primary turn evidence - Dependencies: Agent Runtime
// ------------------------------------------------------------------------------------------------

import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT, validateAgentProviderEvidence } from '@agen-ai/agent-runtime';

export const CODEX_TURN_SELECTION_SOURCE = 'codex.turn_selection.v1';
export const CODEX_SELECTION_REROUTE_LIMIT = 16;

const admissions = ['unchecked', 'checked_before_send', 'invalidated'] as const;
const sources = ['settings_update', 'active_thread_read'] as const;
const unavailableReasons = ['missing_settings', 'ambiguous_turn', 'protected', 'limit'] as const;

type SelectionContext = Readonly<{
  threadId: string;
  turnId: string;
  requested: Readonly<{ model: string | null; reasoningEffort: string | null }>;
  admission: typeof admissions[number];
  reroutes: readonly Readonly<{ fromModel: string; toModel: string; reason: string }>[];
}>;

/** Settings observed for the primary native turn. Backend routing is outside this report. */
export type CodexTurnSelection =
  | (SelectionContext & Readonly<{
      kind: 'reported';
      observed: Readonly<{ model: string; reasoningEffort: string | null; modelProvider: string }>;
      source: typeof sources[number];
    }>)
  | (Partial<SelectionContext> & Readonly<{ kind: 'conflict'; reason: 'settings_disagree' }>)
  | (Partial<SelectionContext> & Readonly<{ kind: 'unavailable'; reason: typeof unavailableReasons[number] }>);

function invalid(): never {
  throw new TypeError('Invalid Codex turn selection evidence.');
}

export function isCodexSelectionText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512 && value === value.trim()
    && value.isWellFormed() && !/[\u0000-\u001F\u007F-\u009F]|\[redacted\]/iu.test(value);
}

function text(value: unknown): string {
  return isCodexSelectionText(value) ? value : invalid();
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value);
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  return allowed.find((candidate) => candidate === value) ?? invalid();
}

// Copy only own JSON fields. Reading the original through property access, iteration or
// serialization could invoke a getter or let a caller change values during validation.
function dataProperty(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) invalid();
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) invalid();
    result[key] = dataProperty(value, key);
  }
  return result;
}

function readReroutes(value: unknown): SelectionContext['reroutes'] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid();
  const count: unknown = Object.getOwnPropertyDescriptor(value, 'length')?.value;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > CODEX_SELECTION_REROUTE_LIMIT) invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.length !== count + 1 || !keys.includes('length')) invalid();
  const reroutes = [];
  for (let index = 0; index < count; index++) {
    if (!keys.includes(String(index))) invalid();
    const { fromModel, toModel, reason } = fields(dataProperty(value, index), ['fromModel', 'toModel', 'reason']);
    reroutes.push(Object.freeze({ fromModel: text(fromModel), toModel: text(toModel), reason: text(reason) }));
  }
  return Object.freeze(reroutes);
}

function readRequest(value: unknown): SelectionContext['requested'] {
  const { model, reasoningEffort } = fields(value, ['model', 'reasoningEffort']);
  return Object.freeze({ model: nullableText(model), reasoningEffort: nullableText(reasoningEffort) });
}

function readReport(data: unknown): CodexTurnSelection {
  const report = fields(data, ['kind', 'threadId', 'turnId', 'requested', 'observed', 'source', 'reroutes', 'admission', 'reason']);
  const { kind, threadId, turnId, requested, reroutes, admission } = report;
  if (kind === 'reported') {
    if (Object.hasOwn(report, 'reason')) invalid();
    const observed = fields(report.observed, ['model', 'reasoningEffort', 'modelProvider']);
    return Object.freeze({
      kind, threadId: text(threadId), turnId: text(turnId), requested: readRequest(requested),
      observed: Object.freeze({
        model: text(observed.model), reasoningEffort: nullableText(observed.reasoningEffort),
        modelProvider: text(observed.modelProvider),
      }),
      source: member(report.source, sources), reroutes: readReroutes(reroutes), admission: member(admission, admissions),
    });
  }
  if (Object.hasOwn(report, 'observed') || Object.hasOwn(report, 'source')) invalid();
  const context = {
    ...(Object.hasOwn(report, 'threadId') && { threadId: text(threadId) }),
    ...(Object.hasOwn(report, 'turnId') && { turnId: text(turnId) }),
    ...(Object.hasOwn(report, 'requested') && { requested: readRequest(requested) }),
    ...(Object.hasOwn(report, 'reroutes') && { reroutes: readReroutes(reroutes) }),
    ...(Object.hasOwn(report, 'admission') && { admission: member(admission, admissions) }),
  };
  if (kind === 'conflict' && report.reason === 'settings_disagree') {
    return Object.freeze({ kind, reason: 'settings_disagree', ...context });
  }
  if (kind === 'unavailable') return Object.freeze({ kind, reason: member(report.reason, unavailableReasons), ...context });
  return invalid();
}

/**
 * Decode a complete attachment from a trusted Codex terminal, throwing TypeError on malformed data.
 * The caller authenticates the journal and checks the enclosing event and its native references.
 */
export function parseCodexTurnSelection(evidence: unknown): CodexTurnSelection {
  try {
    const { category, source, data, dataBytes, originalDataBytes, redacted, truncated, truncationReason } = fields(evidence,
      ['category', 'source', 'data', 'dataBytes', 'originalDataBytes', 'redacted', 'truncated', 'truncationReason']);
    if (category !== 'provider_event' || source !== CODEX_TURN_SELECTION_SOURCE || redacted !== true
      || truncated !== false || truncationReason !== null || typeof dataBytes !== 'number'
      || dataBytes > AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT || originalDataBytes !== dataBytes) invalid();
    const report = readReport(data);
    validateAgentProviderEvidence({ category, source, data: report, dataBytes, originalDataBytes, redacted, truncated, truncationReason });
    return report;
  } catch {
    // Hide any validator or reflection error, including producer-controlled text.
    return invalid();
  }
}
