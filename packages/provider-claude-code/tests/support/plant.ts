// ------------------------------------------------------------------------------------------------
//                plant.ts - Where a credential is planted in a recording (checklist 6)
// ------------------------------------------------------------------------------------------------
// String positions: every distinct string leaf (per event kind and path) of every recorded message,
// permission request, form, dialog, read result and SDK error. Key positions: every key of an object
// the SDK declares as content (a record or opaque value, such as tool inputs, tool results, structured
// output and model usage maps). Stream text: the first recorded text delta, re-chunked so the planted
// value spans one, two or three consecutive delta frames, placed at the start, middle or end of the
// text. Cut streams end a split stream after its first chunk, by a crash or by holding the stream
// until the session closes. A key split across messages: a reply cut at max_tokens and its continuation,
// before the recording's last result or as one more turn. Probes: Claude Code's --version, --help, auth
// help and auth status output.

import { loadClaudeCodeFixture, type ClaudeCodeFixtureEvent, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { recordedProbes } from './replay.js';
import { placed, type PlantLocation } from './routes.js';
import type { SchemaContainers } from './schemaLiterals.js';

type Path = readonly (string | number)[];
export interface Position {
  readonly label: string;
  readonly plant: (value: string, location: PlantLocation) => ClaudeCodeSdkFixture;
}

const ROOTS: Readonly<Record<string, readonly string[]>> = {
  message: ['message'], can_use_tool: ['input', 'options'], elicitation: ['request'], user_dialog: ['request'], client_result: ['result'], error: ['message'],
};

function walk(value: unknown, path: Path, visit: (path: Path, value: unknown) => void): void {
  visit(path, value);
  if (Array.isArray(value)) value.forEach((entry, index) => walk(entry, [...path, index], visit));
  else if (value !== null && typeof value === 'object') for (const [key, entry] of Object.entries(value)) walk(entry, [...path, key], visit);
}

const shape = (path: Path) => path.map((key) => (typeof key === 'number' ? '*' : key)).join('.');
const kindOf = (event: ClaudeCodeFixtureEvent) => {
  const message = event.message as { type?: string; subtype?: string } | undefined;
  return event.kind === 'message' ? `${String(message?.type)}/${String(message?.subtype ?? '')}` : `${event.kind}${event.action ? `:${String(event.action)}` : ''}`;
};

function replaced(fixture: ClaudeCodeSdkFixture, index: number, root: string, change: (tree: unknown) => unknown): ClaudeCodeSdkFixture {
  const events = [...fixture.events];
  events[index] = { ...events[index]!, [root]: change(structuredClone(events[index]![root])) };
  return { ...fixture, events };
}

function setAt(tree: unknown, path: Path, update: (value: unknown) => unknown): unknown {
  if (path.length === 0) return update(tree);
  const parent = path.slice(0, -1).reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], tree) as Record<string | number, unknown>;
  parent[path.at(-1)!] = update(parent[path.at(-1)!]);
  return tree;
}

/** One position per event kind and root path, for string leaves (`keys` false) or content keys (`keys` true). */
export function positions(fixture: ClaudeCodeSdkFixture, containers: SchemaContainers, keys: boolean): Position[] {
  const found: Position[] = [];
  const seen = new Set<string>();
  fixture.events.forEach((event, index) => {
    for (const root of ROOTS[event.kind] ?? []) {
      walk(event[root], [], (path, value) => {
        if (!keys && typeof value === 'string') {
          const label = `${kindOf(event)}|${root}.${shape(path)}`;
          if (seen.has(label)) return;
          seen.add(label);
          found.push({ label,
            plant: (planted, location) => replaced(fixture, index, root, (tree) => setAt(tree, path, (leaf) => placed(String(leaf), planted, location))) });
        }
        const owner = [...path].reverse().find((key): key is string => typeof key === 'string');
        if (keys && value !== null && typeof value === 'object' && !Array.isArray(value) && owner !== undefined && containers.keyed.has(owner)) {
          for (const key of Object.keys(value)) {
            const label = `${kindOf(event)}|${root}.${shape(path)}.{key}`;
            if (seen.has(label)) continue;
            seen.add(label);
            found.push({ label,
              plant: (planted, location) => replaced(fixture, index, root, (tree) => setAt(tree, path, (object) =>
              Object.fromEntries(Object.entries(object as object).map(([name, entry]) => [name === key ? placed(name, planted, location) : name, entry])))) });
          }
        }
      });
    }
  });
  return found;
}

const isTextDelta = (event: ClaudeCodeFixtureEvent | undefined) => event?.kind === 'message'
  && (event.message as { type?: string; event?: { delta?: { type?: string } } }).event?.delta?.type === 'text_delta';

/** Index of the first recorded text delta, if the recording streams text. */
export const streamIndex = (fixture: ClaudeCodeSdkFixture) => fixture.events.findIndex(isTextDelta);

/** The planted value inside the first text delta, cut into `split` consecutive delta frames. */
export function plantStream(fixture: ClaudeCodeSdkFixture, planted: string, location: PlantLocation, split: number): ClaudeCodeSdkFixture {
  const index = streamIndex(fixture);
  const original = fixture.events[index]!.message as { uuid?: string; event: { delta: { text: string } } };
  const text = original.event.delta.text;
  const at = location === 'start' ? 0 : location === 'middle' ? Math.floor(text.length / 2) : text.length;
  const size = Math.ceil(planted.length / split);
  const pieces = Array.from({ length: split }, (_unused, piece) => planted.slice(piece * size, (piece + 1) * size));
  const chunks = pieces.map((piece, position) => `${position === 0 ? text.slice(0, at) : ''}${piece}${position === split - 1 ? text.slice(at) : ''}`);
  const frames = chunks.map((chunk, position) => {
    const message = structuredClone(original);
    message.event.delta.text = chunk;
    if (position > 0 && message.uuid) message.uuid = `${message.uuid.slice(0, -3)}c${String(position).padStart(2, '0')}`;
    return { ...fixture.events[index]!, message };
  });
  return { ...fixture, events: [...fixture.events.slice(0, index), ...frames, ...fixture.events.slice(index + 1)] };
}

/** A two-chunk planted stream that ends after its first chunk: Claude Code is killed, or the stream holds until close. */
export function cutStream(fixture: ClaudeCodeSdkFixture, planted: string, cut: 'crash' | 'close'): ClaudeCodeSdkFixture {
  const split = plantStream(fixture, planted, 'end', 2);
  const index = streamIndex(split);
  const stop = cut === 'crash' ? [{ kind: 'error', name: 'Error', message: 'Claude Code process terminated by signal SIGKILL' }]
    : [{ kind: 'client', action: 'stopTask:held-until-close' }];
  return { ...split, events: [...split.events.slice(0, index + 1), ...stop, ...(cut === 'close' ? split.events.slice(index + 1) : [])] };
}

type Frame = Record<string, any>;

/** structured-output's streamed reply (events 9 to 11 and 14 to 17) as message `id` with `text` and `stop`, in `session` for `prompt`. */
function textMessage(id: string, text: string, stop: string, session: string, prompt: string, serial: string): ClaudeCodeFixtureEvent[] {
  const template = loadClaudeCodeFixture('structured-output').events;
  return [9, 10, 11, 14, 15, 16, 17].map((index, position) => {
    const frame = structuredClone(template[index]!.message) as Frame;
    Object.assign(frame, { session_id: session, uuid: `00000000-0000-4000-8000-0000000e${serial}${String(position).padStart(3, '0')}` });
    if (frame.api_message_id) frame.api_message_id = id;
    if (frame.user_message_uuids) Object.assign(frame, { user_message_uuid: prompt, user_message_uuids: [prompt] });
    if (frame.event?.type === 'message_start') frame.event.message.id = id;
    if (frame.event?.type === 'content_block_delta') frame.event.delta.text = text;
    if (frame.event?.type === 'message_delta') frame.event.delta.stop_reason = stop;
    if (frame.type === 'assistant') Object.assign(frame.message, { id, content: [{ type: 'text', text }] });
    return { ...template[index]!, message: frame } as ClaudeCodeFixtureEvent;
  });
}

/** The recording's last result, when its turn can end with a reply cut short and continued (it has a result and no interrupt). */
export function messageSplitAnchor(fixture: ClaudeCodeSdkFixture, lastTurnInterrupted: boolean): number {
  return lastTurnInterrupted ? -1 : fixture.events.findLastIndex((event) => (event.message as { type?: string } | undefined)?.type === 'result');
}

/**
 * `pieces` split across two messages before the recording's last result: a reply cut at max_tokens, Claude's recovery
 * nudge, and the continuation in the same turn; or the continuation as the first reply of one more turn.
 */
export function splitAcrossMessages(fixture: ClaudeCodeSdkFixture, pieces: readonly [string, string], nextTurn: boolean): ClaudeCodeSdkFixture {
  const events = fixture.events as readonly Frame[];
  const anchor = messageSplitAnchor(fixture, false);
  const init = events.find((event) => event.message?.type === 'system' && event.message.subtype === 'init')!;
  const push = events.slice(0, anchor).findLast((event) => event.kind === 'client' && event.action === 'push_user')!;
  const session = init.message.session_id as string;
  const cut = textMessage('msg_fake_cut', `Your ANTHROPIC_API_KEY is ${pieces[0]}`, 'max_tokens', session, push.message.uuid, '1');
  const text = `${pieces[1]} (from the environment).`;
  if (!nextTurn) {
    const nudge = { kind: 'message', message: { type: 'user', session_id: session, parent_tool_use_id: null, isMeta: true,
      uuid: '00000000-0000-4000-8000-0000000e2000', message: { role: 'user', content: [{ type: 'text', text: 'Output token limit hit. Resume directly.' }] } } };
    const continuation = textMessage('msg_fake_continuation', text, 'end_turn', session, push.message.uuid, '3');
    return { ...fixture, events: [...events.slice(0, anchor), ...cut, nudge, ...continuation, ...events.slice(anchor)] } as unknown as ClaudeCodeSdkFixture;
  }
  const prompt = '00000000-0000-4000-8000-0000000e4000';
  const result = structuredClone(events[anchor]!);
  Object.assign(result.message, { uuid: '00000000-0000-4000-8000-0000000e4001', user_message_uuids: [prompt] });
  const turn = [{ ...push, message: { ...push.message, uuid: prompt } }, { ...init, message: { ...init.message, uuid: '00000000-0000-4000-8000-0000000e4002' } },
    ...textMessage('msg_fake_continuation', text, 'end_turn', session, prompt, '5'), result];
  return { ...fixture, events: [...events.slice(0, anchor), ...cut, events[anchor]!, ...turn, ...events.slice(anchor + 1)] } as unknown as ClaudeCodeSdkFixture;
}

export type Probes = ReturnType<typeof recordedProbes>;
export interface ProbePosition { readonly label: string; readonly plant: (value: string, location: PlantLocation) => Probes }

/** Every probe text, and every string value and key of the auth status document. */
export function probePositions(): ProbePosition[] {
  const probes = recordedProbes();
  const texts = (['version', 'help', 'authHelp'] as const).map((name) => ({
    label: `probe ${name}`, plant: (value: string, location: PlantLocation) => ({ ...probes, [name]: placed(probes[name]!, value, location) }),
  }));
  const status = JSON.parse(probes.authStatus!.stdout) as Record<string, unknown>;
  const document = (change: (copy: Record<string, unknown>) => Record<string, unknown>) =>
    ({ ...probes, authStatus: { ...probes.authStatus!, stdout: `${JSON.stringify(change(structuredClone(status)), null, 2)}\n` } });
  const fields = Object.entries(status).flatMap(([key, entry]) => [
    { label: `auth status key ${key}`, plant: (value: string, location: PlantLocation) =>
      document((copy) => Object.fromEntries(Object.entries(copy).map(([name, item]) => [name === key ? placed(name, value, location) : name, item]))) },
    ...(typeof entry === 'string' ? [{ label: `auth status ${key}`, plant: (value: string, location: PlantLocation) =>
      document((copy) => ({ ...copy, [key]: placed(entry, value, location) })) }] : []),
  ]);
  return [...texts, ...fields];
}
