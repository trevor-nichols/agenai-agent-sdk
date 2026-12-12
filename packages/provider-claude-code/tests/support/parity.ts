// ------------------------------------------------------------------------------------------------
//                parity.ts - Mechanical mutation positions over Claude Code's stdout frames (checklist 10)
// ------------------------------------------------------------------------------------------------
// Every frame the peer writes (support/cliPeer.ts) is mutated, envelopes and control responses
// included. Positions are discovered, not listed:
// - enum: a string leaf whose value is a literal the installed SDKs declare for that property name
//   (support/schemaLiterals.ts), or whose key acts as a tag (type, kind, status, state, mode, source,
//   *_type, *_reason, *Mode, ...) and whose value is a tag-shaped word. One case per position in each
//   distinct frame signature (frame kind plus every tag value it carries), so a text delta and a
//   thinking delta each get their own `event.type` case. The value becomes `<value>_from_a_newer_release`.
// - field: one replay per recorded frame occurrence with a new member on every envelope in that
//   frame. Map keys and application-owned content (tool arguments, structured output) are data.
// - kind and method: an unknown frame kind, an unknown system subtype, and an unknown reverse request.
// - origin: each turn's settling result with an `origin.kind` no SDK declares, stamped (an additive
//   member) and, when it names one prompt, unstamped too: the documented ordering still settles the turn.
// A frame's own kind is exempt: its top-level `type`; for `system` frames also `subtype`; for control
// frames the `request.subtype` (the method) and `response.subtype` (success or error), and a dialog
// request's `dialog_kind` (Claude Code sends a dialog kind only to a client that declared it). Everything
// nested, `result.subtype` included, is mutated.

import { CLAUDE_CODE_MESSAGE_HANDLING } from '../../src/node/messages/catalog.js';
import type { Peer, PeerRecording, PeerStep } from './cliPeer.js';
import type { SchemaContainers } from './schemaLiterals.js';

type Path = readonly (string | number)[];
type Frame = Record<string, unknown>;

export interface EnvelopeCase {
  readonly label: string;
  readonly mutation: 'enum' | 'field' | 'kind' | 'method';
  readonly original?: string;
  /** A turn-ending status (a `result` frame property whose declared values include success). */
  readonly terminal: boolean;
  /** The turn ordinal this frame settles when it is that turn's first result. */
  readonly settles?: number;
  /** The mutated frame's own native content values (not its tags), which a reworded sentence must keep. */
  readonly natives: ReadonlySet<string>;
  /** The step index or response frame (`response:<subtype>:<call>`) and the exact frame text it must write. */
  readonly source: number | string;
  readonly frame: string;
  readonly additiveMembers?: number;
  readonly behavior: PeerRecording['behavior'];
}

const TAG_KEY = /^(?:type|subtype|kind|variant|status|state|mode|trigger|outcome|behavior|destination|source|scope|level|decision|provider)$|(?:_type|Type|_reason|Reason|_mode|Mode|_state|State|_status|Status|_source|Source|_kind|Kind|_tier|Tier|_basis|Basis|_provider|Provider)$/u;
const TAG_VALUE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/u;
const SUCCESS = new Set(['success', 'completed']);
export const NEWER = '_from_a_newer_release';

export function frameKind(frame: Frame): string {
  if (frame.type === 'control_request') return `control_request/${String((frame.request as Frame | undefined)?.subtype)}`;
  if (frame.type === 'control_response') return `control_response/${String((frame.response as Frame | undefined)?.subtype)}`;
  return frame.type === 'system' ? `system/${String(frame.subtype)}` : String(frame.type);
}

function ownKind(frame: Frame, path: Path): boolean {
  const joined = path.join('.');
  return joined === 'type' || (frame.type === 'system' && joined === 'subtype')
    || (frame.type === 'control_request' && (joined === 'request.subtype' || joined === 'request.dialog_kind'))
    || (frame.type === 'control_response' && joined === 'response.subtype');
}

function walk(value: unknown, path: Path, visit: (path: Path, value: unknown) => void): void {
  visit(path, value);
  if (Array.isArray(value)) value.forEach((entry, index) => walk(entry, [...path, index], visit));
  else if (value !== null && typeof value === 'object') for (const [key, entry] of Object.entries(value)) walk(entry, [...path, key], visit);
}

function at(root: unknown, path: Path): Record<string | number, unknown> {
  return path.reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], root) as Record<string | number, unknown>;
}

function additiveFrame(frame: Frame, containers: SchemaContainers): { copy: Frame; members: number } {
  const copy = structuredClone(frame);
  let members = 0;
  walk(frame, [], (path, value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
    // The SDK leaves tool result and dialog payload envelopes opaque.
    if (path.includes('input') || path.some((key) => typeof key === 'string'
      && !['tool_use_result', 'payload', 'requested_schema'].includes(key) && containers.opaque.has(key))
      || containers.maps.has(String(path.at(-1)))) return;
    const envelope = at(copy, path);
    const candidates = ['subtype', 'kind', 'future_type'];
    const key = candidates.find((candidate) => !Object.hasOwn(envelope, candidate)) ?? `future_type${NEWER}`;
    if (Object.hasOwn(envelope, key)) throw new Error(`The additive marker already exists at ${path.join('.')}`);
    envelope[key] = `field${NEWER}`;
    members += 1;
  });
  return { copy, members };
}

/** Array indexes and identifier keys (tool ids, uuids) collapse, so a map keyed by ids is one shape. */
const shape = (path: Path) => path.map((key) => (typeof key === 'number' ? '*' : /\d{3,}|^[0-9a-f-]{36}$/u.test(key) ? '#' : key)).join('.');

/** The property a value is declared under: its key, or for an array element the array's key. */
const declaredKey = (path: Path) => [...path].reverse().find((key): key is string => typeof key === 'string');

/** The write steps and response frames of a peer, each with the source name the peer logs when writing it. */
function frames(peer: Peer): { source: number | string; frame: Frame; replace: (frame: Frame) => Peer }[] {
  const written = peer.steps.flatMap((step, index) => ('write' in step ? [{ source: index as number | string, frame: step.write as Frame,
    replace: (frame: Frame): Peer => ({ ...peer, steps: peer.steps.map((entry, position) => (position === index ? { write: frame } : entry)) }) }] : []));
  const responses = Object.entries(peer.responses).flatMap(([subtype, list]) => list.map((frame, call) => ({
    source: `response:${subtype}:${call}` as number | string, frame: frame as Frame,
    replace: (next: Frame): Peer => ({ ...peer, responses: { ...peer.responses, [subtype]: list.map((entry, position) => (position === call ? next : entry)) } }),
  })));
  return [...written, ...responses];
}

/** Every native string value (three characters or more) Claude Code writes in this session, as published (workspace relative). */
export function nativeStrings(recording: PeerRecording): ReadonlySet<string> {
  return new Set(frames(recording.behavior.peer).flatMap(({ frame }) => [...stringsOf(frame)]));
}

function stringsOf(frame: Frame): Set<string> {
  const values = new Set<string>();
  walk(frame, [], (_path, value) => { if (typeof value === 'string' && value.length >= 3) values.add(value.split('/workspace/project').join('/workspace')); });
  return values;
}

/** Step index of each turn's first result, by the program's rule (support/program.ts). */
function settling(steps: readonly PeerStep[]): Map<number, number> {
  const settles = new Map<number, number>();
  let turn = -1;
  let resulted = true;
  let settled = true;
  steps.forEach((step, index) => {
    if ('awaitUser' in step && resulted) { turn += 1; resulted = false; settled = false; }
    if ('write' in step && (step.write as Frame).type === 'result') {
      resulted = true;
      if (!settled) { settles.set(index, turn); settled = true; }
    }
  });
  return settles;
}

export function envelopeCases(name: string, recording: PeerRecording, literals: ReadonlyMap<string, ReadonlySet<string>>,
  containers: SchemaContainers): EnvelopeCase[] {
  const peer = recording.behavior.peer;
  const settles = settling(peer.steps);
  const cases: EnvelopeCase[] = [];
  const signatures = new Set<string>();
  const isTag = (path: Path, value: unknown): boolean => {
    const key = declaredKey(path);
    return typeof value === 'string' && key !== undefined
      && (literals.get(key)?.has(value) === true || (typeof path.at(-1) === 'string' && TAG_KEY.test(key) && TAG_VALUE.test(value)));
  };
  let natives = new Set<string>();
  const mutate = (entry: ReturnType<typeof frames>[number], change: (copy: Frame) => void) => {
    const copy = structuredClone(entry.frame);
    change(copy);
    return { frame: JSON.stringify(copy), natives, behavior: { ...recording.behavior, peer: entry.replace(copy) } };
  };
  for (const entry of frames(peer)) {
    const kind = frameKind(entry.frame);
    const tags = new Map<string, { path: Path; value: string }>();
    natives = new Set<string>();
    const additive = additiveFrame(entry.frame, containers);
    cases.push({ label: `${name} field ${kind} at frame ${entry.source} (${additive.members} envelopes)`, mutation: 'field', terminal: false,
      source: entry.source, frame: JSON.stringify(additive.copy), additiveMembers: additive.members, natives,
      behavior: { ...recording.behavior, peer: entry.replace(additive.copy) } });
    walk(entry.frame, [], (path, value) => {
      if (typeof value === 'string' && value.length >= 3 && !isTag(path, value)) natives.add(value.split('/workspace/project').join('/workspace'));
    });
    walk(entry.frame, [], (path, value) => {
      if (typeof value === 'string' && isTag(path, value) && !ownKind(entry.frame, path)) {
        const position = `${shape(path)}=${value}`;
        if (!tags.has(position)) tags.set(position, { path, value });
      }
    });
    const signature = `${kind}|${[...tags.keys()].sort().join(',')}`;
    if (signatures.has(signature)) continue;
    signatures.add(signature);
    const handling = CLAUDE_CODE_MESSAGE_HANDLING[typeof entry.frame.subtype === 'string' ? `${String(entry.frame.type)}/${entry.frame.subtype}` : String(entry.frame.type)];
    for (const tag of tags.values()) {
      const key = declaredKey(tag.path)!;
      const terminal = handling === 'turn_result' && [...(literals.get(key) ?? [])].some((value) => SUCCESS.has(value));
      const settled = typeof entry.source === 'number' ? settles.get(entry.source) : undefined;
      cases.push({ label: `${name} enum ${kind}|${shape(tag.path)}=${tag.value}`, mutation: 'enum', original: tag.value, terminal,
        ...(settled === undefined ? {} : { settles: settled }), source: entry.source,
        ...mutate(entry, (copy) => {
          at(copy, tag.path.slice(0, -1))[tag.path.at(-1)!] = `${tag.value}${NEWER}`;
          // SDKResultError: a result that is not `success` carries `errors`, which the SDK's reader requires of an is_error result.
          if (copy.type === 'result' && tag.path.join('.') === 'subtype' && copy.is_error === true && !Array.isArray(copy.errors)) {
            copy.errors = [String(copy.result ?? '')];
          }
        }) });
    }
  }
  return [...cases, ...unknownKinds(name, recording), ...unknownOrigins(name, recording)];
}

const FUTURE_ORIGIN = Object.freeze({ kind: 'future_human_origin' });

function unknownOrigins(name: string, recording: PeerRecording): EnvelopeCase[] {
  const peer = recording.behavior.peer;
  return [...settling(peer.steps).entries()].flatMap(([index, turn]) => {
    const frame = (peer.steps[index] as { write: Frame }).write;
    const prompts = new Set([...(Array.isArray(frame.user_message_uuids) ? frame.user_message_uuids : []), frame.user_message_uuid].filter(Boolean));
    const { user_message_uuid: _single, user_message_uuids: _plural, ...unstamped } = frame;
    const variants: [string, Frame][] = [['stamped', { ...frame, origin: FUTURE_ORIGIN }], ...(prompts.size <= 1 ? [['unstamped', { ...unstamped, origin: FUTURE_ORIGIN }] as [string, Frame]] : [])];
    return variants.map(([variant, copy]): EnvelopeCase => ({
      label: `${name} origin ${FUTURE_ORIGIN.kind} on turn ${turn + 1}'s ${variant} result`, mutation: 'field', terminal: false, source: index,
      frame: JSON.stringify(copy), natives: new Set<string>(),
      behavior: { ...recording.behavior, peer: { ...peer, steps: peer.steps.map((step, position) => (position === index ? { write: copy } : step)) } },
    }));
  });
}

function unknownKinds(name: string, recording: PeerRecording): EnvelopeCase[] {
  const steps = recording.behavior.peer.steps;
  let index = steps.findIndex((step) => 'write' in step && (step.write as Frame).type === 'result');
  if (index < 0) index = steps.findIndex((step) => 'kill' in step || 'exit' in step);
  if (index < 0) return [];
  const sessionId = steps.map((step) => ('write' in step ? (step.write as Frame).session_id : undefined)).find((value) => typeof value === 'string') ?? '';
  const inserted: [EnvelopeCase['mutation'], string, Frame][] = [
    ['kind', 'future_kind', { type: 'future_kind', subtype: 'unseen', session_id: sessionId, uuid: '00000000-0000-4000-8000-f00000000001', text: 'new' }],
    ['kind', 'system/future_subtype', { type: 'system', subtype: 'future_subtype', session_id: sessionId, uuid: '00000000-0000-4000-8000-f00000000002', text: 'new' }],
    ['method', 'control_request/future_request', { type: 'control_request', request_id: 'recorded-future-1', request: { subtype: 'future_request', text: 'new' } }],
  ];
  return inserted.map(([mutation, kind, frame]) => ({
    label: `${name} ${mutation} ${kind}`, mutation, terminal: false, source: index, frame: JSON.stringify(frame), natives: new Set<string>(),
    behavior: { ...recording.behavior, peer: { ...recording.behavior.peer, steps: [...steps.slice(0, index), { write: frame }, ...steps.slice(index)] } },
  }));
}
