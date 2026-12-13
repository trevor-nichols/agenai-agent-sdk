// ------------------------------------------------------------------------------------------------
//                differential.ts - Two replays compared as the application sees them, values substituted - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

/** What one replay returned to the application, and what it wrote to OpenCode. */
export interface ReplayRecord {
  /** Every value the instance returned: outputs, views, readiness, results, errors and callback inputs. */
  readonly public: Readonly<Record<string, unknown>>;
  /** What the provider wrote to OpenCode: every request but a read. */
  readonly writes: readonly unknown[];
  /** Temporary directories this replay used, which differ between replays. */
  readonly roots: readonly string[];
}

/** Entries whose order follows timing between OpenCode's sessions (subagent lookups, answers): compared as a multiset. */
export class Unordered {
  constructor(readonly entries: readonly unknown[]) {}
}

/**
 * Every text the application receives: each string and key, wherever it sits (evidence and request context included),
 * and each list's strings joined in order, so a value split across a list's parts is read whole. `readOutputs` has
 * already joined each item's deltas.
 */
export function publicTexts(value: unknown, texts: string[] = [], seen = new Set<object>()): string[] {
  if (typeof value === 'string') texts.push(value);
  else if (value instanceof Uint8Array) texts.push(Buffer.from(value).toString('utf8'));
  else if (value instanceof Error) publicTexts({ ...value, error: [value.name, value.message, value.stack ?? ''] }, texts, seen);
  if (value === null || typeof value !== 'object' || value instanceof Uint8Array || value instanceof Error || seen.has(value)) return texts;
  seen.add(value);
  const entries = value instanceof Unordered ? value.entries : Array.isArray(value) ? value : Object.values(value);
  if (Array.isArray(entries)) texts.push(entries.filter((entry): entry is string => typeof entry === 'string').join(''));
  if (!(value instanceof Unordered) && !Array.isArray(value)) texts.push(...Object.keys(value));
  for (const entry of entries) publicTexts(entry, texts, seen);
  return texts;
}

/**
 * Members whose strings are machine identifiers (checklist item 6): never rewritten, so a credential planted in one is
 * published as written. A provider reference, a session binding, a history anchor, an option or login method id, a
 * quota's model ids, and a single-select field's selection.
 */
const IDENTIFIER_KEYS = new Set(['providerRefs', 'conversationId', 'historyAnchor', 'optionId', 'methodId', 'modelIds', 'providerLoginId', 'windowId']);
/** Members OpenCode's own JSON names as identifiers or digests (`id`, `sessionID`, `callID`), in evidence and request context. */
const IDENTIFIER_MEMBER = /^(?:id|hash|sha256|digest|[A-Za-z]+(?:ID|Id|IDs|Ids))$/u;
/**
 * A display policy asked whether an event's provider reference may be shown (`fieldRecordingPolicy`'s identities); an
 * artifact's text it is asked about under the same field is not an identifier, which never holds whitespace.
 */
const IDENTITY_INPUT = 'identity identity: ';

/** A replay's public values with each identifier masked, and the identifiers it published, in the order they occur. */
export function splitIdentifiers(value: unknown): Readonly<{ masked: unknown; identifiers: readonly string[] }> {
  const identifiers: string[] = [];
  const seen = new Map<object, unknown>();
  const walk = (entry: unknown, identifier: boolean): unknown => {
    if (typeof entry === 'string') {
      if (identifier) {
        identifiers.push(entry);
        return '<identifier>';
      }
      if (!entry.startsWith(IDENTITY_INPUT) || /\s/u.test(entry.slice(IDENTITY_INPUT.length))) return entry;
      identifiers.push(entry.slice(IDENTITY_INPUT.length));
      return `${IDENTITY_INPUT}<identifier>`;
    }
    if (entry === null || typeof entry !== 'object' || entry instanceof Error || entry instanceof Uint8Array) return entry;
    if (seen.has(entry)) return seen.get(entry);
    if (entry instanceof Unordered) {
      return new Unordered(entry.entries.map((item) => walk(item, identifier)));
    }
    if (Array.isArray(entry)) return entry.map((item) => walk(item, identifier));
    const record = entry as Readonly<Record<string, unknown>>;
    const selection = record.fieldKind === 'single_select';
    const mapped = Object.fromEntries(Object.entries(record).map(([key, item]) =>
      [key, walk(item, identifier || IDENTIFIER_KEYS.has(key) || ((typeof item === 'string' || Array.isArray(item)) && IDENTIFIER_MEMBER.test(key))
        || (selection && key === 'currentValue'))]));
    seen.set(entry, mapped);
    return mapped;
  };
  return { masked: walk(value, false), identifiers };
}

/**
 * Keys whose values are times, or sizes of a record whose strings differ in length between the replays. A display
 * policy's stream pieces (`streamedPieces`) are compared as each item's published text instead: a stream holds a
 * credential's beginning until it resolves, so pieces of different items interleave as their holds resolve. The leak
 * check still reads them.
 */
const VOLATILE_KEYS = new Set(['occurredAt', 'observedAt', 'checkedAt', 'createdAt', 'updatedAt', 'terminalAt', 'expiresAt', 'dataBytes',
  'originalDataBytes', 'byteSize', 'sourceId', 'pid', 'port', 'streamedPieces']);
/**
 * Collections the provider publishes in the code-point order of derived or published values (environment entries by
 * digest id, catalog options by id, file changes by path), so a placeholder and an ordinary value sort apart.
 */
const SORTED_KEYS = new Set(['content', 'commands', 'integrations', 'options', 'changes']);
/** A time the replay read its clock at, wherever it appears (a display policy sees every published identity). */
const TIME = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/gu;
/** Absolute paths and known fixture roots can contain generated harness directory segments. */
const ABSOLUTE_PATH = /(^|[\s"'(<>=:])((?:<root>[/\\]|(?:[a-zA-Z]:)?[/\\])[^\s"'<>]*)/gu;
/** Include the entire generated segment, even if a planting replay replaced part of it. */
const HARNESS_DIRECTORY = /(?<=[/\\])agen-ai-opencode-[^/\\\s"'<>]+/gu;
const URI = /\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/giu;
/** Provider ids made from a random per-server nonce or a digest of what they name, which differ between replays for the same item. */
const DERIVED_ID = /opencode-[a-z_]+-[0-9a-f]{24}|opencode-(?:usage|materialization):[A-Za-z0-9:_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{64}\b/gu;

function maskVolatileText(input: string, roots: readonly string[], substitutions: readonly Substitution[] = []): string {
  // Substituted before URIs are found: a value with a space (a PEM block's header) runs past the URI it begins in.
  const text = substitutions.reduce((result, [from, to]) => result.replaceAll(from, to), roots.reduce((result, root) => result.replaceAll(root, '<root>'), input));
  const normalize = (value: string) => value.replace(TIME, '<time>').replace(DERIVED_ID, '<id>')
    .replace(ABSOLUTE_PATH, (_, before: string, located: string) => before + located.replace(HARNESS_DIRECTORY, '<directory>'));
  let [result, end] = ['', 0];
  for (const uri of text.matchAll(URI)) {
    result += normalize(text.slice(end, uri.index));
    result += uri[0].toLowerCase().startsWith('file:') ? uri[0].slice(0, 7) + normalize(uri[0].slice(7)) : uri[0];
    end = uri.index + uri[0].length;
  }
  return result + normalize(text.slice(end));
}

/** An identifier with the provider's derived ids, times and temporary directories masked, as `canonical` masks them. */
export const maskedIdentifier = (identifier: string, roots: readonly string[]): string => maskVolatileText(identifier, roots);

function errorFacts(error: unknown): unknown {
  return error instanceof Error ? { name: error.name, message: error.message, reasonCode: (error as { reasonCode?: unknown }).reasonCode ?? null } : error;
}

/** The item, request or collaboration node an output is about; the turn's own outputs share one subject. */
function subjectOf(output: AgentProviderOutput): string {
  if (output.kind === 'artifact') return `artifact:${output.candidate.descriptor.artifactId}`;
  if (output.kind !== 'event') return output.kind;
  const payload = output.event.payload as Readonly<Record<string, unknown>>;
  const request = payload.request as { requestId?: string } | undefined;
  const node = payload.node as { collaborationId?: string } | undefined;
  return String(payload.itemId ?? request?.requestId ?? payload.requestId ?? node?.collaborationId ?? 'turn');
}

const CONTINUATION = /(?::continuation)+$/u;

/**
 * Outputs as the application reads them: one sequence per subject, the subjects a multiset, each item's deltas joined per
 * stream (where a chunk ends, and when one stream's text comes beside another's, follows the replay's random server
 * password, a possible start of which a stream holds back), and
 * the waiting and running transitions left out, whose number follows whether OpenCode's answer or next event comes first.
 * A detached subagent step continued in a later turn's item (`providerRefs.itemId` with `:continuation`) is one text: its
 * items' deltas are joined on the item it first opened, since where a turn boundary falls follows timing and holds.
 */
export function readOutputs(outputs: readonly AgentProviderOutput[]): Unordered {
  const subjects = new Map<string, unknown[]>();
  const text = new Map<string, string>();
  const steps = new Map<string, string>();
  for (const output of outputs) {
    if (output.kind === 'event' && output.event.type === 'turn.state_changed') continue;
    const subject = subjectOf(output);
    const reference = output.kind === 'event' && output.event.providerRefs?.itemId !== undefined
      ? `${String(output.event.providerRefs.conversationId)}\u0000${String(output.event.providerRefs.itemId)}` : undefined;
    if (reference !== undefined && output.kind === 'event' && output.event.type === 'item.started' && !CONTINUATION.test(reference)) {
      if (!steps.has(reference)) steps.set(reference, subject);
    }
    if (output.kind === 'event' && output.event.type === 'content.delta') {
      const step = reference !== undefined && CONTINUATION.test(reference) ? steps.get(reference.replace(CONTINUATION, '')) ?? subject : subject;
      const stream = `${step}\u0000${output.event.payload.streamKind}`;
      text.set(stream, (text.get(stream) ?? '') + output.event.payload.delta);
      continue;
    }
    const entry = output.kind === 'artifact' ? { artifact: output.candidate.descriptor,
      ...(output.candidate.source.kind === 'bytes' ? { bytes: Buffer.from(output.candidate.source.bytes).toString('utf8') } : {}) } : output;
    subjects.set(subject, [...(subjects.get(subject) ?? []), entry]);
  }
  for (const [stream, joined] of text) {
    const [subject, streamKind] = stream.split('\u0000') as [string, string];
    subjects.set(subject, [...(subjects.get(subject) ?? []), { streamKind, text: joined }]);
  }
  return new Unordered([...subjects.values()]);
}

type Substitution = readonly [from: string, to: string];

/** The message id the provider mints for each compaction request (`compactionId`), new in every replay. */
const COMPACTION_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u;

/** Writes with each compaction request's minted id masked; every other id stays as written. */
function mintedIdsMasked(writes: readonly unknown[]): unknown[] {
  return writes.map((write) => {
    const request = write as { path?: unknown; body?: { id?: unknown } };
    return typeof request.path === 'string' && request.path.endsWith('/compact') && typeof request.body?.id === 'string'
      && COMPACTION_ID.test(request.body.id) ? { ...request, body: { ...request.body, id: '<compaction-id>' } } : write;
  });
}

/** `value` as plain JSON, with derived ids, times and temporary directories masked, and each `from` read as its `to`, in order. */
function canonical(value: unknown, roots: readonly string[], substitutions: readonly Substitution[]): unknown {
  const text = (input: string) => maskVolatileText(input, roots, substitutions);
  const ancestors = new Set<object>();
  const walk = (entry: unknown, key = ''): unknown => {
    if (VOLATILE_KEYS.has(key)) return '<volatile>';
    if (typeof entry === 'string') return text(entry);
    if (entry instanceof Error) return walk(errorFacts(entry), key);
    if (entry instanceof Uint8Array) return text(Buffer.from(entry).toString('utf8'));
    if (entry === null || typeof entry !== 'object') return entry ?? null;
    if (ancestors.has(entry)) return '<cycle>';
    ancestors.add(entry);
    try {
      if (entry instanceof Unordered || (Array.isArray(entry) && SORTED_KEYS.has(key))) {
        return (entry instanceof Unordered ? entry.entries : entry as unknown[]).map((item) => walk(item))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      }
      if (Array.isArray(entry)) return entry.map((item) => walk(item));
      return Object.fromEntries(Object.entries(entry).map(([name, item]) => [text(name), walk(item, name)]));
    } finally {
      ancestors.delete(entry);
    }
  };
  return walk(value);
}

/**
 * The checklist's differential (item 6): the replay with the credential and the replay with an ordinary value of the
 * same length publish the same once the placeholder stands for the ordinary value, and write the same to OpenCode
 * once the ordinary value stands for the credential.
 */
export function assertSameReplay(label: string, input: Readonly<{
  credential: ReplayRecord;
  ordinary: ReplayRecord;
  /**
   * Without values, the two replays must publish and write exactly the same. `fragments`: where a stream was cut inside
   * a value, the ordinary value's beginning the ordinary replay published, and what the credential replay must publish
   * for the credential's beginning in its place (D56: the placeholder from half the credential on, else the beginning).
   * `splits`: native values that split the value across one stream, each ordinary value's text and what the credential
   * replay must show for it where a field mirrors it alone, read after the ordinary value whole, which a stream joins.
   */
  values?: Readonly<{ credential: string; ordinary: string; placeholder: string; fragments?: readonly Substitution[]; splits?: readonly Substitution[];
    /** The credential is learned with a final line feed (a key's exact PEM export), so the placeholder replaces one that follows it. */
    lineEnded?: boolean }>;
}>): void {
  const roots = [...input.credential.roots, ...input.ordinary.roots];
  const { values } = input;
  const whole: Substitution[] = values ? [...values.lineEnded ? [[`${values.ordinary}\n`, values.placeholder] as const] : [], [values.ordinary, values.placeholder]] : [];
  assert.deepEqual(canonical(input.credential.public, roots, []),
    canonical(input.ordinary.public, roots, values ? [...whole, ...values.splits ?? [], ...values.fragments ?? []] : []),
    `${label}: what the application received differs beyond the credential replaced`);
  assert.deepEqual(canonical(new Unordered(mintedIdsMasked(input.credential.writes)), roots, values ? [[values.credential, values.ordinary]] : []),
    canonical(new Unordered(mintedIdsMasked(input.ordinary.writes)), roots, []), `${label}: what the provider wrote to OpenCode differs beyond the credential`);
}
