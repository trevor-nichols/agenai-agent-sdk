// ------------------------------------------------------------------------------------------------
//                textExactlyOnce.ts - One Codex text reported by its pieces and its item's copies, split at every point, many items to a turn - Dependencies: credentialDifferential, displayScriptedTurns
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import type { CodexRecordedTurn } from '../../src/testing/index.js';
import { differences, replay, type DifferentialRun } from './credentialDifferential.js';
import { AT, isDelta, piece, playTurns, scriptedTurn, stringsIn } from './displayScriptedTurns.js';

export const KEY = 'exactly-once-synthetic-0123456789abcdef';
/** The baseline's `CODEX_ACCESS_TOKEN`, which no text holds. */
const UNRELATED = 'unrelated-env-ordinary-zyxwvutsrqponmlkj';

// ------------------------------------------------------------------------------------------------
//                Texts and splits
// ------------------------------------------------------------------------------------------------

/** An emoji with a skin tone (two surrogate pairs), a combining sequence, CJK and another emoji, between ASCII. */
export const TEXT = 'Ok 👍🏽 e\u0301 中文 😀.';
/** The other part of an item whose field holds several: streamed whole before the split part, or only copied after it. */
const COMPANION = ' 中 😀';

const high = (unit = '') => /[\uD800-\uDBFF]/u.test(unit);
const low = (unit = '') => /[\uDC00-\uDFFF]/u.test(unit);
/** Whether `at` falls between the halves of a surrogate pair. */
export const insidePair = (text: string, at: number) => high(text[at - 1]) && low(text[at]);
/** Every point between two UTF-16 code units of `text`, both ends included. */
export const points = (text: string) => Array.from({ length: text.length + 1 }, (_, at) => at);
/** The points a Codex delta can end at: every delta is a Rust `String`, whole scalar values. */
export const boundaries = (text: string) => points(text).filter((at) => !insidePair(text, at));
/** `text` cut at `cuts`, ascending points inside it. */
export const cut = (text: string, cuts: readonly number[]) => [0, ...cuts].map((from, index) => text.slice(from, cuts[index] ?? text.length));

// ------------------------------------------------------------------------------------------------
//                Routes
// ------------------------------------------------------------------------------------------------

type Phase = 'start' | 'running' | 'final';

export interface Route {
  /** The stream each of the item's parts is published on: reasoning's summary and content hold several parts. */
  readonly kinds: readonly [string] | readonly [string, string];
  /** Whether Codex's start of the item holds the text it has so far, which its pieces then continue. */
  readonly seeded?: true;
  /**
   * Whether the item has a status, so an `item/completed` with one the provider does not know leaves it open.
   * An agent message, a plan and reasoning have none (app-server-protocol `v2/item.rs:315-351`): their
   * `item/completed` is their outcome. A command's is required (`:354-378`).
   */
  readonly open?: true;
  readonly at: (method: string, params: CodexJsonObject) => CodexAppServerInboundMessage;
  /** Codex's messages before the items': the spawn of the subagent that streams them. */
  readonly before?: readonly CodexAppServerInboundMessage[];
  readonly item: (id: string, parts: readonly string[], phase: Phase) => CodexJsonObject;
  /** Codex's messages carrying `delta` of part `part`, where `opens` marks the part's first. */
  readonly piece: (id: string, part: number, delta: string, opens: boolean) => readonly (readonly [string, CodexJsonObject])[];
}

/** A status the provider does not know: Codex's `item/completed` with it leaves the item open. */
const open = (phase: Phase): CodexJsonObject => (phase === 'running' ? { status: 'notYetKnown' } : {});
const textPiece = (method: string): Route['piece'] => (itemId, _part, delta) => [[method, { itemId, delta }]];
const message = (id: string, [text = '']: readonly string[], phase: Phase) => ({ type: 'agentMessage', id, text, ...open(phase) });
const CHILD = 'thread-child-exact';
const child = (method: string, params: CodexJsonObject): CodexAppServerInboundMessage =>
  ({ method, params: { threadId: CHILD, turnId: 'turn-child-exact', ...params } });
const SPAWN = piece('item/completed', { item: {
  type: 'collabAgentToolCall', id: 'spawn-exact', tool: 'spawnAgent', status: 'completed', senderThreadId: AT.threadId,
  receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: 'running' } }, prompt: 'Look around.',
} });

const summaryPiece: Route['piece'] = (itemId, summaryIndex, delta, opens) => [
  ...(opens && summaryIndex > 0 ? [['item/reasoning/summaryPartAdded', { itemId, summaryIndex }] as const] : []),
  ['item/reasoning/summaryTextDelta', { itemId, summaryIndex, delta }],
];
const contentPiece: Route['piece'] = (itemId, contentIndex, delta) => [['item/reasoning/textDelta', { itemId, contentIndex, delta }]];
const command = (id: string, [text]: readonly string[], phase: Phase): CodexJsonObject => ({
  type: 'commandExecution', id, command: 'pnpm test', cwd: '/workspace', commandActions: [], aggregatedOutput: text ?? null,
  ...(phase === 'final' ? { status: 'completed', exitCode: 0 } : phase === 'start' ? { status: 'inProgress' } : open(phase)),
});

export const ROUTES: Readonly<Record<string, Route>> = {
  'an agent message': { kinds: ['assistant_text'], seeded: true, at: piece, item: message, piece: textPiece('item/agentMessage/delta') },
  'a plan': {
    kinds: ['plan_text'], at: piece, piece: textPiece('item/plan/delta'),
    item: (id, [text = ''], phase) => ({ type: 'plan', id, text, ...open(phase) }),
  },
  'each reasoning summary part': {
    kinds: ['reasoning_summary', 'reasoning_summary'], at: piece, piece: summaryPiece,
    item: (id, summary, phase) => ({ type: 'reasoning', id, summary, content: [], ...open(phase) }),
  },
  'each reasoning content part': {
    kinds: ['reasoning_text', 'reasoning_text'], at: piece, piece: contentPiece,
    item: (id, content, phase) => ({ type: 'reasoning', id, summary: [], content, ...open(phase) }),
  },
  "a reasoning item's summary and content": {
    kinds: ['reasoning_summary', 'reasoning_text'], at: piece,
    item: (id, [summary, content], phase) => ({ type: 'reasoning', id, summary: summary === undefined ? [] : [summary], content: content === undefined ? [] : [content], ...open(phase) }),
    piece: (itemId, part, delta, opens) => (part === 0 ? summaryPiece : contentPiece)(itemId, 0, delta, opens),
  },
  'command output': { kinds: ['command_output'], open: true, at: piece, item: command, piece: textPiece('item/commandExecution/outputDelta') },
  "a subagent's message in the parent turn": {
    kinds: ['assistant_text'], seeded: true, at: child, before: [SPAWN], item: message, piece: textPiece('item/agentMessage/delta'),
  },
  "a subagent's command output in the parent turn": {
    kinds: ['command_output'], open: true, at: child, before: [SPAWN], item: command, piece: textPiece('item/commandExecution/outputDelta'),
  },
};

// ------------------------------------------------------------------------------------------------
//                Cases
// ------------------------------------------------------------------------------------------------

/**
 * What reports a case's item: Codex's piece of one part, or the item's copy of its parts so far, at its start,
 * open, or final; or the end of the parent's turn, after which the case goes on in the parent's next turn.
 */
export type Step = readonly ['piece', number, string] | readonly [Phase, readonly string[]] | readonly ['turn'];
/** A step on the split part: a piece of it, the item's start or open copy holding it up to a point, the final copy, or a turn's end. */
export type PartStep = readonly ['piece', string] | readonly ['start' | 'running', number] | readonly ['final'] | readonly ['turn'];

export interface Case {
  readonly id: string;
  readonly parts: readonly string[];
  readonly steps: readonly Step[];
}

/** Codex's pieces carrying `slices`, the empty ones left out. */
export const streamed = (slices: readonly string[]): PartStep[] => slices.filter((slice) => slice !== '').map((slice) => ['piece', slice]);
export const FINAL: PartStep = ['final'];

/**
 * One case for each step list `split` gives for `text`. Where the item's field holds two parts, `text` is
 * split once as the first part (before a part only the copies hold) and once as the second (after a part
 * streamed whole), so each case's streams must be its parts, each once and in order.
 */
export function casesOf(route: Route, text: string, split: (text: string) => readonly (readonly PartStep[])[]): Case[] {
  const placements = route.kinds.length === 1 ? [[text]] : [[text, COMPANION], [COMPANION, text]];
  return placements.flatMap((parts) => {
    const at = parts.indexOf(text);
    const before: Step[] = parts.slice(0, at).map((whole, index) => ['piece', index, whole]);
    const widen = (step: PartStep): Step => step[0] === 'piece' ? ['piece', at, step[1]]
      : step[0] === 'final' ? ['final', parts] : step[0] === 'turn' ? step : [step[0], [...parts.slice(0, at), text.slice(0, step[1])]];
    return split(text).map((steps) => ({ parts, steps: [...before, ...steps.map(widen)] }));
  }).map((value, index) => ({ id: `item-exact-${index}`, ...value }));
}

/** Codex's messages for one case in each of the parent's turns: its item's start, unless its first step is a seeded start, then each step. */
function caseTurns(route: Route, { id, steps }: Case): CodexAppServerInboundMessage[][] {
  const opened = new Set<number>();
  const turns = [steps[0]?.[0] === 'start' ? [] : [route.at('item/started', { item: route.item(id, [], 'start') })]];
  for (const step of steps) {
    if (step[0] === 'turn') turns.push([]);
    else if (step[0] !== 'piece') turns.at(-1)!.push(route.at(step[0] === 'start' ? 'item/started' : 'item/completed', { item: route.item(id, step[1], step[0]) }));
    else {
      turns.at(-1)!.push(...route.piece(id, step[1], step[2], !opened.has(step[1])).map(([method, params]) => route.at(method, params)));
      opened.add(step[1]);
    }
  }
  return turns;
}

/** The parent's turns holding all the cases: in each, one item after another, or each item's next message in turn. */
function exactTurns(route: Route, cases: readonly Case[], interleaved: boolean): CodexRecordedTurn[] {
  const each = cases.map((value) => caseTurns(route, value));
  return Array.from({ length: Math.max(1, ...each.map((turns) => turns.length)) }, (_, turn) => {
    const segments = each.map((turns) => turns[turn] ?? []);
    const longest = Math.max(0, ...segments.map((messages) => messages.length));
    const messages = interleaved
      ? Array.from({ length: longest }, (_, index) => segments.flatMap((messages) => messages.slice(index, index + 1)))
      : segments;
    return scriptedTurn([...turn === 0 ? route.before ?? [] : [], ...messages.flat()]);
  });
}

/**
 * The turns of `cases`, played in one session through the public driver with `token` as the instance's
 * `CODEX_ACCESS_TOKEN`, and with `policy` an identity display policy that records each value it sees.
 */
export const playExact = (route: Route, cases: readonly Case[], { token = UNRELATED, interleaved = false, policy = false } = {}) => {
  const turnsByPrompt = Object.fromEntries(exactTurns(route, cases, interleaved).map((turn, index) => [`exact-${index + 1}`, turn]));
  return replay({ env: { CODEX_ACCESS_TOKEN: token }, turnsByPrompt, policy }, async (codex) => (await playTurns(codex, Object.keys(turnsByPrompt))).flat());
};

/** What the display policy saw for `field`, in order, joined. */
export function policySaw(run: DifferentialRun, field: string): string {
  return run.callbacks.flatMap((value, index) => {
    const context = run.callbacks[index + 1] as { field?: unknown } | undefined;
    return typeof value === 'string' && context?.field === field ? [value] : [];
  }).join('');
}

// ------------------------------------------------------------------------------------------------
//                Readers
// ------------------------------------------------------------------------------------------------

/** Each item's published deltas, by Codex's item id and stream kind, in order. */
export function itemDeltas(published: readonly unknown[]): Map<string, Record<string, string[]>> {
  const items = new Map<string, Record<string, string[]>>();
  for (const output of published.filter(isDelta)) {
    const { providerRefs, payload } = output.event as typeof output.event & { providerRefs: { itemId: string } };
    const kinds = items.get(providerRefs.itemId) ?? {};
    kinds[payload.streamKind] = [...kinds[payload.streamKind] ?? [], payload.delta];
    items.set(providerRefs.itemId, kinds);
  }
  return items;
}

/** The cases whose item did not publish exactly its parts' `shown` text, each once and in order on its part's stream, and nothing else. */
export function wrong(route: Route, cases: readonly Case[], published: readonly unknown[], shown = (text: string) => text): string[] {
  const items = itemDeltas(published);
  return cases.flatMap(({ id, parts, steps }) => {
    const streams = Object.fromEntries(Object.entries(items.get(id) ?? {}).map(([kind, deltas]) => [kind, deltas.join('')]));
    const expected: Record<string, string> = {};
    for (const [index, part] of parts.entries()) expected[route.kinds[index]!] = `${expected[route.kinds[index]!] ?? ''}${part}`;
    const each = Object.fromEntries(Object.entries(expected).map(([kind, text]) => [kind, shown(text)]));
    return isDeepStrictEqual(streams, each) ? [] : [`${JSON.stringify(steps)} published ${JSON.stringify(streams)}`];
  });
}

const IDENTIFIERS = new Set(['threadId', 'turnId', 'itemId', 'summaryIndex', 'contentIndex']);

/** A delta's evidence as one value whenever it names nothing but where the text belongs. */
function citedStream(output: unknown): unknown {
  if (!isDelta(output)) return output;
  const { data = {} } = (output as { evidence?: { data?: Record<string, unknown> } }).evidence ?? {};
  const named = Object.entries(data).filter(([field]) => !IDENTIFIERS.has(field)).map(([, value]) => value);
  return stringsIn(named).length > 0 ? output : { ...output, evidence: '<stream source>' };
}

/** The run with each item's deltas moved to just before its outcome, and the items that published a delta after it. */
function atOutcome(run: DifferentialRun): { run: DifferentialRun; late: string[] } {
  const waiting = new Map<string, unknown[]>();
  const ended = new Set<string>();
  const late: string[] = [];
  const published = run.published.flatMap((output) => {
    const event = (output as { event?: { type?: string; providerRefs?: { itemId?: string } } }).event;
    const item = event?.providerRefs?.itemId ?? '';
    if (isDelta(output)) {
      if (ended.has(item)) late.push(item);
      waiting.set(item, [...waiting.get(item) ?? [], citedStream(output)]);
      return [];
    }
    if (event?.type !== 'item.completed') return [output];
    ended.add(item);
    const deltas = waiting.get(item) ?? [];
    waiting.delete(item);
    return [...deltas, output];
  });
  return { run: { ...run, published: [...published, ...[...waiting.values()].flat()] }, late };
}

/**
 * The planted run against the baseline as `differences` compares them, except for where each stream's text
 * stands among its item's other events: text that could begin a credential waits for the stream's next
 * source, so it can follow an open copy's update the baseline's preceded, and be cited from that source. Each
 * item's deltas are compared at its outcome, as one stream, after checking that none follows the outcome.
 * Evidence carrying any text beyond the identifiers of where the text belongs still counts.
 */
export function baselineProblems(baseline: DifferentialRun, planted: DifferentialRun): readonly string[] {
  const [expected, actual] = [atOutcome(baseline), atOutcome(planted)];
  return [
    ...[...expected.late, ...actual.late].map((item) => `${item} published text after its outcome`),
    ...differences({ run: expected.run, value: KEY }, { run: actual.run, value: KEY }, { streams: true }).problems,
  ];
}
