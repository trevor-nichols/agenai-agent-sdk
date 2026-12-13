// ------------------------------------------------------------------------------------------------
//                publicReading.ts - What one replay published, as parity compares it: leaves, subjects and vocabulary (D36) - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

type Json = Record<string, unknown>;
const record = (value: unknown): Json | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
const join = (path: string, key: string) => (path ? `${path}.${key}` : key);

// ------------------------------------------------------------------------------------------------
//                What Differs By Construction
// ------------------------------------------------------------------------------------------------

/** Keys whose values differ between two runs of one replay. Each entry says why. */
export const VOLATILE_KEYS: Readonly<Record<string, string>> = Object.freeze({
  occurredAt: 'when the provider published an event',
  observedAt: 'when the provider read an environment inventory',
  checkedAt: 'when the provider read readiness or authentication state',
  createdAt: 'when a collaboration node appeared',
  updatedAt: 'when a collaboration node changed',
  terminalAt: 'when a collaboration node ended',
  delta: "where a streamed chunk ends: the credential guard holds back a tail that could begin the server password the provider "
    + 'generates for each run, so each item\'s chunks are compared joined',
  sourceId: "the quota port's random identity for its instance",
});

/**
 * Identifiers the provider derives from a per-server random revision or nonce (items, requests, fields, usage series);
 * the native identifiers they stand for (`providerRefs`, `requestContext`, evidence) are compared as leaves, and each
 * subject they name is an ordinal.
 */
export const PROVIDER_ID = /^opencode-[a-z_-]+-[0-9a-f]{24}$|^opencode-(?:usage|materialization):[0-9a-f]{16}(?::\d+)?$/u;

/** Events whose number differs between two runs of one replay. Their leaves are compared as present, not counted. */
export const UNCOUNTED_EVENTS: Readonly<Record<string, Readonly<{ sequence: 'left out' | 'one step per run'; reason: string }>>> = Object.freeze({
  'turn.state_changed': { sequence: 'left out', reason: "whether OpenCode's 204 to a reply or its next event arrives first decides "
    + 'how many waiting and running transitions a turn makes' },
  'content.delta': { sequence: 'left out', reason: 'a stream holds back what could begin a credential, the per-run server password '
    + 'included, until it resolves, so how many chunks a text streams in, and where they fall among its item\'s updates, follow the '
    + 'holds; each item\'s joined text is counted' },
});

/** The order an item's streams are joined in: the `unknown` stream first, others by kind. */
const STREAM_ORDER = ['unknown', 'command_output', 'file_change_output'];
const compareStreams = (left: string, right: string) => {
  const [leftItem, leftRank, leftKind] = left.split('\u0000') as [string, string, string];
  const [rightItem, rightRank, rightKind] = right.split('\u0000') as [string, string, string];
  const rank = (value: string) => (value === '-1' ? STREAM_ORDER.length : Number(value));
  return leftItem.localeCompare(rightItem) || rank(leftRank) - rank(rightRank) || leftKind.localeCompare(rightKind);
};

/** Keys whose values follow a classification or another leaf, which is compared instead. */
export const DERIVED_KEYS: Readonly<Record<string, string>> = Object.freeze({
  title: "the provider's name for an item's kind; a dynamic tool's title repeats its toolName, which is compared",
  streamKind: "a stream's kind follows its item's: a command's result streams as `command_output`, a tool of no known kind's as "
    + '`unknown`; the item kind is compared, and the text in either',
  accountLabel: 'named only for a connection of a known account type; its label stays in readiness\' connection list',
  dataBytes: 'the size of a published record, which follows the length of every value in it',
  originalDataBytes: 'the size of a published record, which follows the length of every value in it',
});

// ------------------------------------------------------------------------------------------------
//                Protocol Vocabulary
// ------------------------------------------------------------------------------------------------

/**
 * Protocol vocabulary the provider derives from a native classification, compared slot by slot (subject, record, path).
 * A slot a changed classification alters, adds or removes may read only as one of its key's conservative values, or
 * be left out where `absent` says so: never success, never a more specific kind.
 */
export const VOCABULARY: Readonly<Record<string, Readonly<{ conservative: readonly string[]; absent?: true; reason: string }>>> = Object.freeze({
  itemKind: { conservative: ['dynamic_tool_call', 'unknown'], reason: 'AGENT_ITEM_KINDS: a tool OpenCode did not ship before is a '
    + 'dynamic tool call; `unknown` names no kind' },
  status: { conservative: ['pending', 'failed', 'unknown', 'unavailable'], reason: 'AGENT_ITEM_STATUSES, plan steps, AGENT_INTEGRATION_STATUSES '
    + 'and authentication: a failure that is not an interrupt is `failed` (never `canceled` or `completed`), a step neither started nor '
    + 'ended is `pending`, an MCP server whose status says nothing is `unavailable` (`degraded` claims a reachable one), no evidence is `unknown`' },
  changeKind: { conservative: ['unknown'], reason: 'AGENT_FILE_CHANGE_KINDS: `unknown` claims no creation, change, deletion or rename' },
  trigger: { conservative: ['unknown'], reason: 'AGENT_CONTEXT_COMPACTION_TRIGGERS: `unknown` claims neither the user nor OpenCode started it' },
  kind: { conservative: ['tool', 'other', 'unknown'], reason: "an approval subject's kind (`command`, `file_change`, `tool`, `other`) "
    + "follows its item's: an item of no known kind is a tool's" },
  type: { conservative: ['unknown'], reason: "a readiness connection's type: `unknown` is no evidence of an account" },
  mode: { conservative: ['unknown'], reason: "AGENT_DEFINITION_MODES: an environment agent's mode" },
  priority: { conservative: [], absent: true, reason: "a plan step's priority: one the provider does not know is left out, never guessed" },
  completeness: { conservative: ['partial'], reason: 'a quota reading holding something the provider cannot read is partial' },
  included: { conservative: ['unknown'], reason: "AgentAccountQuotaAllowance, from OpenCode Go's window statuses" },
  extra: { conservative: ['unknown'], reason: "AgentAccountQuotaAllowance, from OpenCode Go's window statuses" },
  reserve: { conservative: ['unknown'], reason: "AgentAccountQuotaAllowance, from OpenCode Go's window statuses" },
});

// ------------------------------------------------------------------------------------------------
//                Reading
// ------------------------------------------------------------------------------------------------

export interface PublicReading {
  /** Every string, number and boolean leaf outside uncounted events and the exclusions, counted. */
  readonly leaves: ReadonlyMap<string, number>;
  /** The leaves of uncounted events. */
  readonly present: ReadonlySet<string>;
  /** Each subject's public record types in order: an item, request, collaboration, login or turn, or a value a drive returned. */
  readonly sequences: ReadonlyMap<string, readonly string[]>;
  /** Each vocabulary leaf, by `<subject> <record type>#<ordinal among the subject's records of that type> <path>`. */
  readonly slots: ReadonlyMap<string, Readonly<{ key: string; value: string }>>;
  /** Each request by its native id: its prompt, every option and every field as the application received them. */
  readonly requests: ReadonlyMap<string, unknown>;
}

/** A leaf the case replaced at its source: the value itself, or the parts the provider splits it into (an MCP server's and tool's name). */
function replacedBy(replaced: readonly unknown[], value: string): boolean {
  return replaced.some((original) => typeof original === 'string'
    && (original === value || original.startsWith(`${value}_`) || original.endsWith(`_${value}`)));
}

type Token = (kind: string, id: unknown) => string;

/** The subject an event is about; provider ids carry a random nonce, so each subject is the ordinal of its first appearance. */
function eventSubject(event: Json, token: Token): string {
  const payload = record(event.payload);
  const node = record(payload?.node);
  if (node) return token('collaboration', node.collaborationId);
  const request = record(payload?.request);
  if (request || String(event.type).startsWith('request.')) return token('request', request?.requestId ?? payload?.requestId);
  if (payload?.itemId !== undefined) return token('item', payload.itemId);
  return `turn ${String(event.turnId)}`;
}

/**
 * Native evidence ties decision content to the exact ask, even when two approvals share a tool item. Returns how many
 * orderings it checked: each request's subject or fields, and each preview or display mark matched to its request.
 */
export function assertDecisionOrder(values: readonly unknown[], nativeEvents: readonly Json[]): number {
  let checked = 0;
  const nativeRequests = new Map<unknown, unknown>();
  for (const event of nativeEvents) {
    if (event.type === 'permission.asked' && typeof event.id === 'string') nativeRequests.set(event.id, record(event.data)?.id);
  }
  const opened = new Map<unknown, number>();
  const started = new Set<unknown>();
  for (const [index, value] of values.entries()) {
    const output = record(value);
    const event = output?.kind === 'event' ? record(output.event) : undefined;
    const payload = record(event?.payload);
    if (event?.type === 'item.started') started.add(payload?.itemId);
    if (event?.type !== 'request.opened') continue;
    const request = record(payload?.request);
    const native = record(record(output?.requestContext)?.data)?.nativeId ?? record(event.providerRefs)?.requestId;
    opened.set(native, index);
    checked += 1;
    if (request?.requestKind === 'approval') {
      const item = record(request.subject)?.itemId;
      assert.ok(started.has(item), `request ${String(native)}: its approval subject precedes request.opened`);
    } else if (request?.requestKind === 'elicitation') {
      assert.ok(Array.isArray(request.fields) && request.fields.length > 0, `request ${String(native)}: its fields arrive with request.opened`);
    }
  }
  for (const [index, value] of values.entries()) {
    const output = record(value);
    const event = output?.kind === 'event' ? record(output.event) : undefined;
    if (!event) continue;
    const evidence = record(output?.evidence);
    const code = record(event.payload)?.code;
    const mark = event.type === 'runtime.warning' && (code === 'opencode_permission_display_altered' || code === 'opencode_form_display_altered');
    const preview = evidence?.source === 'permission.asked' && (event.type === 'content.delta' || event.type === 'item.updated');
    if (!mark && !preview) continue;
    const native = mark ? record(event.providerRefs)?.requestId : nativeRequests.get(record(evidence?.data)?.id);
    const open = opened.get(native);
    if (open === undefined) continue;
    assert.ok(index < open, `request ${String(native)}: ${mark ? 'display mark' : 'decision content'} must precede request.opened`);
    checked += 1;
  }
  return checked;
}

/**
 * Reads published values. `unrepresentable` names what the case's reading has no place for, left out like volatile keys:
 * a key, or `<key>[1:]` for every entry of a `<key>` list after the first.
 */
export function readPublished(values: readonly unknown[], replaced: readonly unknown[],
  unrepresentable: Readonly<Record<string, string>> = {}, nativeEvents: readonly Json[] = []): PublicReading {
  assertDecisionOrder(values, nativeEvents);
  const leaves = new Map<string, number>();
  const present = new Set<string>();
  const sequences = new Map<string, string[]>();
  const records = new Map<string, number>();
  const slots = new Map<string, Readonly<{ key: string; value: string }>>();
  const requests = new Map<string, unknown>();
  const streamed = new Map<string, string>();
  const ordinals = new Map<string, Map<string, number>>();
  const token: Token = (kind, id) => {
    const seen = ordinals.get(kind) ?? ordinals.set(kind, new Map()).get(kind)!;
    if (!seen.has(String(id))) seen.set(String(id), seen.size);
    return `${kind} ${seen.get(String(id))}`;
  };
  let [returned, artifacts] = [0, 0];
  for (const value of values) {
    const output = record(value);
    const event = output?.kind === 'event' ? record(output.event) : undefined;
    const kind = typeof output?.kind === 'string' && ['event', 'artifact', 'authentication'].includes(output.kind) ? output.kind : undefined;
    const type = event ? String(event.type) : kind ?? 'value';
    const subject = event ? eventSubject(event, token) : kind === 'authentication' ? token('login', record(output?.progress)?.attemptId)
      : kind === 'artifact' ? `artifact ${artifacts++}` : `value ${returned++}`;
    const uncounted = UNCOUNTED_EVENTS[type];
    const sequence = sequences.get(subject) ?? sequences.set(subject, []).get(subject)!;
    if (uncounted?.sequence !== 'left out' && !(uncounted && sequence.at(-1) === type)) sequence.push(type);
    const series = `${subject} ${type}`;
    const ordinal = uncounted ? undefined : records.get(series) ?? 0;
    if (ordinal !== undefined) records.set(series, ordinal + 1);
    // An error's own vocabulary (its recovery) belongs to an outcome the outcome check judges.
    const walk = (entry: unknown, path: string, key: string, inError: boolean): void => {
      if (Array.isArray(entry)) {
        return entry.slice(0, `${key}[1:]` in unrepresentable ? 1 : undefined).forEach((item, index) => walk(item, `${path}[${index}]`, key, inError));
      }
      const object = record(entry);
      if (object) return Object.entries(object).forEach(([name, item]) => walk(item, join(path, name), name, inError || key === 'error'));
      if (typeof entry !== 'string' && typeof entry !== 'number' && typeof entry !== 'boolean') return;
      if (key in VOLATILE_KEYS || key in DERIVED_KEYS || key in unrepresentable || path === 'kind' || path === 'event.type') return;
      // Vocabulary is compared whatever OpenCode sent: its native statuses share their names with the protocol's.
      if (key in VOCABULARY) {
        if (!inError && ordinal !== undefined) slots.set(`${series}#${ordinal} ${path}`, { key, value: String(entry) });
        return;
      }
      if (typeof entry === 'string' && (PROVIDER_ID.test(entry) || replacedBy(replaced, entry))) return;
      const leaf = `${typeof entry}:${entry}`;
      if (uncounted) present.add(leaf);
      else leaves.set(leaf, (leaves.get(leaf) ?? 0) + 1);
    };
    // A delta's own fields (which native event it answered, its references) follow where a hold resolved; its text counts joined.
    if (type !== 'content.delta') walk(value, '', '', false);
    const payload = record(event?.payload);
    if (type === 'content.delta' && typeof payload?.itemId === 'string') {
      const stream = `${payload.itemId}\u0000${STREAM_ORDER.indexOf(String(payload.streamKind))}\u0000${String(payload.streamKind)}`;
      streamed.set(stream, (streamed.get(stream) ?? '') + String(payload.delta));
    }
    const request = record(payload?.request);
    if (type === 'request.opened' && request) {
      const native = record(record(output?.requestContext)?.data)?.nativeId ?? record(event?.providerRefs)?.requestId;
      const fields = Array.isArray(request.fields) ? request.fields.map((field) => ({ ...record(field), fieldId: undefined })) : undefined;
      requests.set(String(native), { prompt: request.prompt, options: request.options, fields });
    }
  }
  // An item's text joins its streams in one order, whatever kind its classification gives the result: an approval's
  // preview leads the `unknown` stream, which a command's own output follows.
  const items = new Map<string, string>();
  for (const [stream, text] of [...streamed].sort(([left], [right]) => compareStreams(left, right))) {
    const item = stream.slice(0, stream.indexOf('\u0000'));
    items.set(item, (items.get(item) ?? '') + text);
  }
  for (const text of items.values()) leaves.set(`string:${text}`, (leaves.get(`string:${text}`) ?? 0) + 1);
  return { leaves, present, sequences, slots, requests };
}
