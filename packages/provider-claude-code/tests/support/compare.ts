// ------------------------------------------------------------------------------------------------
//                compare.ts - Public-output parity between an unmutated and a mutated replay (checklist 10)
// ------------------------------------------------------------------------------------------------
// Judged at the public runtime output: every string and number leaf the unmutated replay publishes
// appears in the mutated one (apart from the mutated value itself, the provider's own classifications
// of it, and per-run identifiers and clocks; a sentence the provider composed may be reworded only if
// the same field still carries every native value it carried); each subject's leaves and the whole
// turn's keep their order; every approval reaches the application with every option and every form with
// every field; the provider writes the same frames to Claude Code (an echo of the mutated input in a
// reply is the native reply, and the SDK itself refuses an unknown reverse request); every turn settles
// with the same outcome, except that an unknown turn-ending status never settles as `completed` (and the
// structured output only a completed turn carries is reported as a protocol gap).
// Whole-turn order leaves out the request lifecycle (requests, their subject items and the turn state
// changes they cause): the SDK calls canUseTool as soon as it reads the control_request, before the
// provider has consumed the messages read ahead of it, so where a prompt lands among neighbouring items
// varies between two identical replays of the real SDK. Each subject's own order is still compared.
// A replay whose drive deadline or learning budget fired is a timing failure, reported alone (support/replay.ts).
// An unknown stream event type previews no tool call: each tool item is then judged from its last snapshot.

import { NEWER, type EnvelopeCase } from './parity.js';
import { timerFailures, type ReplayResult } from './replay.js';

/** Clocks and identifiers drawn per run. */
export const VOLATILE_KEYS = new Set(['occurredAt', 'createdAt', 'updatedAt', 'terminalAt', 'checkedAt', 'observationId', 'scopeId',
  'populationId', 'containedIn', 'requestId']);
/** Keys whose values are the provider's classification of a native value (the event's own type included) or ids it makes from one. */
const CLASSIFICATION_KEYS = new Set(['type', 'status', 'outcome', 'itemKind', 'kind', 'state', 'trigger', 'changeKind', 'decision',
  'streamKind', 'success', 'error', 'recovery', 'category', 'code',
  'itemId', 'collaborationId', 'parentCollaborationId', 'rootCollaborationId', 'artifactId']);

type Json = unknown;

function walk(value: Json, path: readonly string[], visit: (path: readonly string[], value: Json) => void): void {
  visit(path, value);
  if (Array.isArray(value)) value.forEach((entry) => walk(entry, path, visit));
  else if (value !== null && typeof value === 'object') for (const [key, entry] of Object.entries(value)) walk(entry, [...path, key], visit);
}

/** Leaves in publication order, as `subject|key=value`; the subject is the item, request or node the event is about. */
export function contentLeaves(outputs: readonly unknown[], includeClassifications = false): string[] {
  const leaves: string[] = [];
  for (const output of outputs as { event?: { type?: string; payload?: Record<string, unknown> } }[]) {
    const payload = output.event?.payload ?? {};
    const request = payload.request as { title?: string } | undefined;
    const node = payload.node as { collaborationId?: string } | undefined;
    const subject = String(payload.itemId ?? node?.collaborationId ?? (request ? `request:${String(request.title)}` : output.event?.type ?? 'output'));
    walk(output, [], (path, value) => {
      if (path.some((key) => VOLATILE_KEYS.has(key))
        || (!includeClassifications && (path.length === 2 && path[0] === 'event' && ['protocolVersion', 'sessionId', 'turnId'].includes(path[1]!)))
        || (!includeClassifications && path.some((key) => CLASSIFICATION_KEYS.has(key)))) return;
      if (typeof value === 'string' || typeof value === 'number' || (includeClassifications && typeof value === 'boolean')) {
        const key = includeClassifications ? path.join('.') : path.at(-1) ?? '';
        leaves.push(`${subject}|${key}=${includeClassifications ? JSON.stringify(value) : String(value)}`);
      }
    });
  }
  return leaves;
}

const RACY = /^(?:request:|claude-request-subject:|turn\.state_changed\|)/u;

/** Every option of every approval and every field of every form, without per-run ids. */
export function requestShapes(requests: readonly unknown[]): string {
  return JSON.stringify(requests, (key, value: unknown) => (VOLATILE_KEYS.has(key) ? undefined : value));
}

/**
 * Each approval's option ids in order and each form's fields (id, optionality, choices); their text is
 * judged as leaves, and a field's kind is the provider's classification of its native type.
 */
function requestSkeleton(requests: readonly unknown[]): string {
  return JSON.stringify((requests as { requestKind: string; options?: { optionId: string }[]; fields?: { fieldId: string;
    required?: boolean; options?: { value: string }[] }[] }[]).map((request) => request.requestKind === 'approval'
    ? ['approval', request.options!.map((option) => option.optionId)]
    : [request.requestKind, request.fields?.map((field) => [field.fieldId, field.required, field.options?.map((option) => option.value)])]));
}

/** A schema as written, without the additive members a mutation adds (an unknown member never changes how a field is read). */
const withoutAdditive = (schema: unknown) => JSON.stringify(schema, (_key, value: unknown) => (value !== null && typeof value === 'object'
  && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).filter(([, member]) => member !== `field${NEWER}`)) : value));

/** Form fields whose own schema the mutated frame changed (all of them when a value of the schema around them changed). */
export function reclassified(entry: Pick<EnvelopeCase, 'frame'>): ReadonlySet<string> | 'all' {
  if (!entry.frame) return new Set();
  const schema = (JSON.parse(entry.frame) as { request?: { requested_schema?: { properties?: Record<string, unknown> } } }).request?.requested_schema;
  if (!schema) return new Set();
  const { properties = {}, ...around } = schema;
  if (withoutAdditive(around).includes(NEWER)) return 'all';
  return new Set(Object.entries(properties).filter(([, field]) => withoutAdditive(field).includes(NEWER)).map(([key]) => key));
}

/**
 * What the provider wrote, with the mutation's own markers taken out where Claude's reply echoes native
 * input. Form answers are compared exactly, except a field whose schema the mutation changed: its value
 * follows the field's kind, the provider's classification. A withdrawal carries the same per-run prompt
 * identity omitted from the input frames.
 */
function replies(result: ReplayResult, entry: EnvelopeCase): string {
  const changed = reclassified(entry);
  const echoed = JSON.stringify(result.replies, function (this: Record<string, unknown>, key, value: unknown) {
    if (value === `field${NEWER}`) return undefined;
    if (this.subtype === 'cancel_async_message' && key === 'message_uuid' && typeof value === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)) return '<live prompt>';
    if (key === 'content' && typeof this.action === 'string' && value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, answer]) => [name, changed === 'all' || changed.has(name) ? '<answer>' : answer]));
    }
    return typeof value === 'string' ? value.split(NEWER).join('') : value;
  });
  return entry.mutation === 'method' ? JSON.stringify((JSON.parse(echoed) as { reply?: { request_id?: string } }[])
    .filter((frame) => frame.reply?.request_id !== 'recorded-future-1')) : echoed;
}

/** Losses are judged without the subject: a provider-made item id may follow the classification. */
const withoutSubject = (leaf: string) => leaf.slice(leaf.indexOf('|') + 1);
const leafKey = (leaf: string) => leaf.slice(0, leaf.indexOf('=') + 1);
const leafValue = (leaf: string) => leaf.slice(leaf.indexOf('=') + 1);

/**
 * A leaf the provider composed itself (its value is no native value) may be reworded when a classification
 * it renders changes, if the same field is still published and still carries every native value it carried.
 */
function reworded(leaf: string, candidate: string, natives: ReadonlySet<string>, entry: EnvelopeCase): boolean {
  const value = leafValue(leaf);
  if (leafKey(candidate) !== leafKey(leaf) || natives.has(value)) return false;
  const carried = [...entry.natives].filter((native) => native !== entry.original && value.includes(native));
  return carried.every((native) => leafValue(candidate).includes(native));
}

export function outcomes(outputs: readonly unknown[]): string[] {
  return (outputs as { event?: { type?: string; payload?: { outcome?: string } } }[])
    .filter((output) => output.event?.type === 'turn.completed').map((output) => String(output.event!.payload!.outcome));
}

const withoutMutation = (entry: EnvelopeCase) => (leaf: string) => !(entry.original && leaf.endsWith(`=${entry.original}`));

/** `key=value` leaves of each completed turn's JSON structured output. */
function structuredLeaves(outputs: readonly unknown[], turn: number): string[] {
  const turns = (outputs as { event?: { type?: string; payload?: { structuredOutput?: { kind?: string; value?: unknown } } } }[])
    .filter((output) => output.event?.type === 'turn.completed');
  const structured = turns[turn]?.event?.payload?.structuredOutput;
  const leaves: string[] = [];
  if (structured?.kind === 'json') walk(structured.value, [], (path, value) => {
    if (typeof value === 'string' || typeof value === 'number') leaves.push(`${path.at(-1) ?? ''}=${String(value)}`);
  });
  return leaves;
}

/** Match each occurrence once. Exact matches get first claim before any permitted rewording. */
function subtract(before: readonly string[], after: readonly string[], matches = (left: string, right: string) => left === right) {
  const remaining = [...after];
  const unmatched = before.filter((leaf) => {
    const index = remaining.findIndex((candidate) => matches(leaf, candidate));
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
  return { unmatched, remaining };
}

function inOrder(before: readonly string[], after: readonly string[], exact: boolean): boolean {
  if (exact) return before.length === after.length && before.every((leaf, index) => leaf === after[index]);
  const common = subtract(before, subtract(before, after).unmatched).unmatched;
  let next = 0;
  for (const leaf of after) if (leaf === common[next]) next += 1;
  return next === common.length;
}

/**
 * Agent Protocol gaps a mutation exposes rather than provider defects: an unknown turn-ending status
 * fails a turn that completed, and the protocol carries JSON structured output only on a completed turn
 * (agent-protocol turns/types.ts), so that output cannot reach the application.
 */
export function protocolGaps(entry: EnvelopeCase, baseline: ReplayResult, mutated: ReplayResult): string[] {
  if (!entry.terminal || entry.settles === undefined) return [];
  const now = outcomes(mutated.outputs)[entry.settles];
  if (outcomes(baseline.outputs)[entry.settles] !== 'completed' || now === 'completed') return [];
  const lost = subtract(structuredLeaves(baseline.outputs, entry.settles), structuredLeaves(mutated.outputs, entry.settles)).unmatched;
  return lost.length ? [`${entry.label}: structured output ${lost.join(', ')} has no place on a ${String(now)} turn`] : [];
}

type ItemOutput = { event?: { type?: string; payload?: { itemId?: string } } };

/**
 * A stream event whose type the provider no longer recognises previews nothing: a tool call it would have opened at its streamed block
 * opens at its assistant frame instead, with the whole input. On such a mutation each tool item is judged from its last snapshot before
 * it completes; the snapshots its input published while it streamed are a preview, not owed.
 */
function withoutToolPreviews(entry: EnvelopeCase, outputs: readonly unknown[]): readonly unknown[] {
  if (entry.mutation !== 'enum' || (JSON.parse(entry.frame) as { type?: string }).type !== 'stream_event') return outputs;
  const snapshot = (output: ItemOutput) => (output.event?.type === 'item.started' || output.event?.type === 'item.updated')
    && output.event.payload?.itemId?.startsWith('claude-tool:') === true;
  const last = new Map<string, number>();
  (outputs as ItemOutput[]).forEach((output, index) => { if (snapshot(output)) last.set(output.event!.payload!.itemId!, index); });
  return (outputs as ItemOutput[]).filter((output, index) => !snapshot(output) || last.get(output.event!.payload!.itemId!) === index);
}

export function outputParityFailures(entry: EnvelopeCase, baseline: ReplayResult, mutated: ReplayResult, natives: ReadonlySet<string>): string[] {
  const timers = timerFailures(entry.label, { unmutated: baseline, mutated });
  if (timers.length > 0) return timers;
  const failures: string[] = [];
  const fail = (reason: string) => failures.push(`${entry.label}: ${reason}`);
  const exact = entry.mutation === 'field';
  const before = contentLeaves(withoutToolPreviews(entry, baseline.outputs), exact);
  const after = contentLeaves(withoutToolPreviews(entry, mutated.outputs), exact);
  const gap = entry.settles !== undefined && protocolGaps(entry, baseline, mutated).length > 0 ? structuredLeaves(baseline.outputs, entry.settles) : [];
  const values = subtract(before.filter(withoutMutation(entry)).map(withoutSubject), after.map(withoutSubject));
  const unmatched = exact ? values.unmatched
    : subtract(values.unmatched, values.remaining, (leaf, candidate) => reworded(leaf, candidate, natives, entry)).unmatched;
  const lost = subtract(unmatched, gap).unmatched;
  if (lost.length) fail(`lost ${lost.slice(0, 3).join(' ; ').slice(0, 300)}`);
  if (exact && values.remaining.length) fail(`added ${values.remaining.slice(0, 3).join(' ; ').slice(0, 300)}`);
  const sameOrder = (keep: (leaf: string) => boolean) =>
    inOrder(before.filter((leaf) => keep(leaf) && withoutMutation(entry)(leaf)), after.filter(keep), exact);
  const subjectOf = (leaf: string) => leaf.slice(0, leaf.indexOf('|'));
  const kept = new Set(after.map(subjectOf));
  const subjects = [...new Set(before.map(subjectOf))].filter((subject) => exact || kept.has(subject));
  const moved = subjects.find((subject) => !sameOrder((leaf) => leaf.startsWith(`${subject}|`)));
  if (moved !== undefined) fail(`publication order changed within ${moved}`);
  else if (!sameOrder((leaf) => !RACY.test(leaf))) fail('publication order changed across the turn');
  const requests = exact ? requestShapes : requestSkeleton;
  if (requests(mutated.requests) !== requests(baseline.requests)) fail('an approval option or form field changed or was withheld');
  const was = outcomes(baseline.outputs);
  const now = outcomes(mutated.outputs);
  if (now.length !== was.length) fail(`turns settled ${now.length} of ${was.length}`);
  for (const [turn, outcome] of was.entries()) {
    if (entry.terminal && entry.settles === turn) {
      if (now[turn] === 'completed') fail(`an unknown turn-ending status settled turn ${turn + 1} as completed`);
    } else if (now[turn] !== outcome) fail(`turn ${turn + 1} ${String(now[turn])} instead of ${outcome}`);
  }
  if (mutated.errors.length > baseline.errors.length) fail(String((mutated.errors.at(-1) as Error).message).slice(0, 160));
  return failures;
}

export function parityFailures(entry: EnvelopeCase, baseline: ReplayResult, mutated: ReplayResult, natives: ReadonlySet<string>): string[] {
  const failures = outputParityFailures(entry, baseline, mutated, natives);
  if (timerFailures(entry.label, { unmutated: baseline, mutated }).length > 0) return failures;
  const fail = (reason: string) => failures.push(`${entry.label}: ${reason}`);
  if (!mutated.written.includes(`${String(entry.source)} ${entry.frame}`)) fail('the mutated frame never reached the SDK');
  if (replies(mutated, entry) !== replies(baseline, entry)) fail('the provider wrote different frames to Claude Code');
  if (entry.mutation === 'method' && !(mutated.replies as { reply?: { request_id?: string; subtype?: string } }[])
    .some((frame) => frame.reply?.request_id === 'recorded-future-1' && frame.reply.subtype === 'error')) fail('the unknown request was not refused');
  return failures;
}
