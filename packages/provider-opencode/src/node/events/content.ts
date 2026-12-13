// ------------------------------------------------------------------------------------------------
//                content.ts - OpenCode assistant text and reasoning as canonical message items
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createOpenCodeHeldStream } from '../credentialStream.js';
import type { OpenCodeFittedText } from '../fittedText.js';

import type { OpenCodeEvent } from './stream.js';
import { openCodeClosedStatus, type OpenCodeClosure } from './toolOutcome.js';
import {
  nativeCount,
  nativeId,
  openCodeItemId,
  openCodeOutput,
  openCodeProviderRefs,
  openCodeStepKey,
  type OpenCodeContentState,
  type OpenCodeContentStep,
  type OpenCodeTurnContext,
  type OpenCodeTurnState,
} from './types.js';

const CONTENT_TYPES = new Set([
  'session.text.started', 'session.text.delta', 'session.text.ended',
  'session.reasoning.started', 'session.reasoning.delta', 'session.reasoning.ended',
]);

export function isOpenCodeContentEvent(type: string): boolean {
  return CONTENT_TYPES.has(type);
}

interface ContentInput {
  readonly context: OpenCodeTurnContext;
  readonly state: OpenCodeTurnState;
  readonly occurredAt: string;
}

type Kind = OpenCodeContentState['kind'];

function snapshot(item: OpenCodeContentState, status: 'in_progress' | 'completed' | 'failed' | 'canceled', final = false) {
  const title = item.kind === 'assistant_message' ? 'Assistant response' : 'Reasoning summary';
  return { itemId: item.itemId, itemKind: item.kind, status, title: final ? `${title}, as OpenCode ended it` : title } as const;
}

/** How much of a part's received text is kept as text, at its end: an ended text that ends among it is carried whole. */
const OPENCODE_RECEIVED_TAIL = 4_096;
/** How much is kept from its start: a shorter ended text ending there is compared at its native position (review 32 A). */
const OPENCODE_RECEIVED_OPENING = 1_048_576;

function newStep(kind: Kind, reference: string): OpenCodeContentStep {
  return { kind, reference, received: 0, head: createHash('sha256'), tail: '', opening: '', stream: createOpenCodeHeldStream(), seam: '' };
}

/** An ended part's next piece for output past it: it continues the part's position, so OpenCode's whole ended text adds only what is past it. */
function continued(step: OpenCodeContentStep, reference: string): OpenCodeContentStep {
  return { ...newStep(step.kind, reference), received: step.received, head: step.head.copy(), tail: step.tail, opening: step.opening,
    ...(step.plan ? { plan: step.plan } : {}) };
}

const digestOf = (text: string) => createHash('sha256').update(text, 'utf16le').digest('base64');

/** OpenCode's text for a part, counted as received. */
function receive(step: OpenCodeContentStep, text: string): void {
  if (step.opening.length < OPENCODE_RECEIVED_OPENING) step.opening += text.slice(0, OPENCODE_RECEIVED_OPENING - step.opening.length);
  step.received += text.length;
  const tail = step.tail + text;
  const leaving = Math.max(0, tail.length - OPENCODE_RECEIVED_TAIL);
  step.head.update(tail.slice(0, leaving), 'utf16le');
  step.tail = tail.slice(leaving);
}

/** Whether `ended` matches the text received for the part over their common length, which reaches into the kept tail. */
function agrees(step: OpenCodeContentStep, ended: string): boolean {
  const kept = step.received - step.tail.length;
  return ended.length >= kept && createHash('sha256').update(ended.slice(0, kept), 'utf16le').digest('hex') === step.head.copy().digest('hex')
    && step.tail.startsWith(ended.slice(kept, step.received));
}

/** Whether OpenCode's ended text begins with everything received for the part. */
const extendsReceived = (step: OpenCodeContentStep, ended: string) => ended.length >= step.received && agrees(step, ended);
/**
 * Whether a shorter ended text ends where nothing kept shows it is a prefix: past the kept opening, before the kept tail.
 * The memory bound's one residual (review 33 A): such a text is published whole, as a rewrite, and a warning says so.
 */
const unverifiable = (step: OpenCodeContentStep, ended: string) => ended.length < step.received - step.tail.length
  && ended.length > step.opening.length;
/** Whether the text received for the part carries OpenCode's ended text whole: it streamed already, and nothing of it is new. */
const carriedByReceived = (step: OpenCodeContentStep, ended: string) => ended.length < step.received
  && (ended.length <= step.opening.length ? step.opening.startsWith(ended) : agrees(step, ended));

/** Whether an event for an ended part carries output past what the part published: a delta's text, or an ended text it does not carry. */
function pastEnd(step: OpenCodeContentStep, event: OpenCodeEvent): boolean {
  if (event.type.endsWith('.delta')) return typeof event.data.delta === 'string' && event.data.delta !== '';
  const ended = typeof event.data.text === 'string' ? event.data.text : undefined;
  if (ended === undefined || digestOf(ended) === step.final) return false;
  return ended.length === step.received ? !agrees(step, ended) : !carriedByReceived(step, ended);
}

/** A delta's text with a surrogate pair OpenCode split across deltas joined; any other value carries no text. */
function streamable(step: OpenCodeContentStep, value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const joined = step.seam + value;
  step.seam = /[\uD800-\uDBFF]$/u.test(joined) ? joined.slice(-1) : '';
  return joined.slice(0, joined.length - step.seam.length);
}

/** Text a part's stream released, published on its item; a plan agent's answer is kept for its artifact as published. */
function published(input: ContentInput, item: OpenCodeContentState, text: OpenCodeFittedText, native: OpenCodeEvent | undefined): AgentProviderOutput[] {
  if (item.kind === 'assistant_message' && input.state.agent === 'plan') {
    item.step.plan = input.context.display.credentials.join([item.step.plan ?? '', text]);
  }
  if (!text.text) return [];
  const chunks = input.context.display.chunks(text, item.kind === 'assistant_message' ? 'content.text' : 'content.reasoning');
  const refs = openCodeProviderRefs(input.context, item.reference);
  return chunks.map((chunk) => openCodeOutput(input.context, input.occurredAt, {
    type: 'content.delta',
    providerRefs: refs,
    payload: { itemId: item.itemId, streamKind: item.kind === 'assistant_message' ? 'assistant_text' : 'reasoning_summary', delta: chunk },
  }, native));
}

/**
 * The one release path of a part's text, whatever item it is in: `delta` through the part's own stream (D56). The part
 * is one native value and its stream's whole text; `ending` settles both, `later` being OpenCode's rewritten ended text,
 * an item of its own that may add a replacement and never releases one.
 */
function release(input: ContentInput, item: OpenCodeContentState, delta: string, native: OpenCodeEvent | undefined,
  ending = false, later = ''): AgentProviderOutput[] {
  const { stream } = item.step;
  const { credentials } = input.context.display;
  const pieces = [credentials.hold(stream, delta), ...(ending ? [credentials.settle(stream), credentials.end(stream, later)] : [])];
  return published(input, item, credentials.join(pieces), native);
}

/**
 * OpenCode scheduled a retry of the model call (`session.retry.scheduled`, naming the failed attempt's message): every
 * part of that message still open ends its native value there, as a native value ends where the harness ends it,
 * this turn's and any an earlier turn carried. Only the value's redaction state ends; the item, its reconciliation and its
 * stream continue with whatever OpenCode sends next, and only OpenCode's own events end them. A carried part gets this
 * turn's item only when its settled value publishes text.
 */
export function endOpenCodeAttempt(input: ContentInput & { readonly event: OpenCodeEvent }): readonly AgentProviderOutput[] {
  const messageId = nativeId(input.event.data.assistantMessageID);
  if (!messageId) return [];
  const { credentials } = input.context.display;
  const open = [...input.state.content].flatMap(([part, item]) => item.terminal || !part.startsWith(`${messageId}:`) ? []
    : published(input, item, credentials.settle(item.step.stream), input.event));
  const prefix = openCodeStepKey(input.context.nativeSessionId, '');
  const carried = [...input.state.carried.steps].flatMap(([key, step]) => {
    const part = key.slice(prefix.length);
    if (!key.startsWith(prefix) || !part.startsWith(`${messageId}:`) || input.state.content.has(part)) return [];
    const text = credentials.settle(step.stream);
    if (!text.text) return [];
    const { item, opened } = itemFor(input, part, step.kind, input.event);
    return [...opened, ...published(input, item, text, input.event)];
  });
  return [...open, ...carried];
}

function lifecycle(input: ContentInput, item: OpenCodeContentState, type: 'item.started' | 'item.completed',
  status: Parameters<typeof snapshot>[1], native?: OpenCodeEvent, final = false): AgentProviderOutput {
  return openCodeOutput(input.context, input.occurredAt, {
    type, providerRefs: openCodeProviderRefs(input.context, item.reference), payload: snapshot(item, status, final),
  }, native);
}

/**
 * How many pieces each part has opened, by the turn's content: a repeated start opens the next, and so does output past
 * the part's end (item 4).
 */
const PIECES = new WeakMap<object, Map<string, number>>();

const pieceOf = (input: ContentInput, part: string) => {
  const piece = PIECES.get(input.state.content)?.get(part) ?? 1;
  return piece === 1 ? part : `${part}:piece-${piece}`;
};

/** This turn's item for a part: its first, the continuation of a part an earlier turn's item began, or the piece after `from`. */
function itemFor(input: ContentInput, part: string, kind: Kind, native?: OpenCodeEvent,
  from?: OpenCodeContentStep): Readonly<{ item: OpenCodeContentState; opened: AgentProviderOutput[] }> {
  const known = input.state.content.get(part);
  if (known) return { item: known, opened: [] };
  const itemId = openCodeItemId(input.context, kind, pieceOf(input, part));
  const key = openCodeStepKey(input.context.nativeSessionId, part);
  const carried = input.state.carried.steps.get(key);
  const step = carried ?? (from ? continued(from, itemId) : newStep(kind, itemId));
  input.state.carried.steps.set(key, step);
  const item: OpenCodeContentState = { itemId, kind, step, reference: carried ? `${step.reference}:continuation` : step.reference, terminal: false };
  input.state.content.set(part, item);
  return { item, opened: [lifecycle(input, item, 'item.started', 'in_progress', native)] };
}

/**
 * One session's text and reasoning, in its scope. OpenCode's ended text completes whatever the part's deltas left out;
 * one that does not extend them is published whole, as the part's next item.
 */
export function mapOpenCodeContentEvent(input: ContentInput & { readonly event: OpenCodeEvent }): readonly AgentProviderOutput[] {
  const { event } = input;
  const messageId = nativeId(event.data.assistantMessageID);
  if (!messageId) return [];
  const kind: Kind = event.type.startsWith('session.text.') ? 'assistant_message' : 'reasoning';
  const part = `${messageId}:${kind}:${nativeCount(event.data.ordinal) ?? 0}`;
  // A repeated start opens a separate piece of its own text, the one before ending where its text ended if it is still
  // open; output past an ended piece opens one continuing it, and nothing else reaches an ended piece.
  const known = input.state.content.get(part);
  const restart = known !== undefined && event.type.endsWith('.started');
  const beyond = !restart && known?.terminal === true && pastEnd(known.step, event);
  if (known?.terminal && !restart && !beyond) return [];
  const closed = known && (restart || beyond) ? nextPiece(input, part, known, event) : [];
  const { item, opened: started } = itemFor(input, part, kind, event, beyond ? known?.step : undefined);
  const opened = [...closed, ...started];
  if (event.type.endsWith('.delta')) {
    const delta = streamable(item.step, event.data.delta);
    if (!delta) return opened;
    receive(item.step, delta);
    return [...opened, ...release(input, item, delta, event)];
  }
  if (!event.type.endsWith('.ended')) return opened;
  const { step } = item;
  const ended = typeof event.data.text === 'string' ? event.data.text : undefined;
  // What streamed carries of the ended text is never published again: only text past it, or a rewrite whole.
  const extending = ended === undefined || extendsReceived(step, ended) || carriedByReceived(step, ended);
  const rest = ended === undefined ? step.seam : extending ? ended.slice(step.received) : '';
  step.seam = '';
  if (ended !== undefined) step.final = digestOf(ended);
  if (rest) receive(step, rest);
  const outputs = [...opened, ...release(input, item, rest, event, true, extending ? '' : ended)];
  item.terminal = true;
  input.state.carried.steps.delete(openCodeStepKey(input.context.nativeSessionId, part));
  if (kind === 'assistant_message' && input.state.agent === 'plan') input.state.planText = step.plan;
  outputs.push(lifecycle(input, item, 'item.completed', 'completed', event));
  if (!extending && ended && unverifiable(step, ended)) {
    outputs.push(openCodeOutput(input.context, input.occurredAt, { type: 'runtime.warning', providerRefs: openCodeProviderRefs(input.context, item.reference),
      payload: { code: 'opencode_ended_text_unverified', message: 'OpenCode ended a text shorter than what streamed, ending past the part the provider keeps to compare it; it is published whole, as OpenCode ended it.' } }, event));
  }
  if (!extending && ended) outputs.push(...endedDifferently(input, part, kind, ended, event));
  return outputs;
}

/** Ends `item`, the part's open piece, where its text ended, and makes room for the part's next piece. */
function nextPiece(input: ContentInput, part: string, item: OpenCodeContentState, event: OpenCodeEvent): AgentProviderOutput[] {
  const outputs = item.terminal ? [] : [...release(input, item, item.step.seam, event, true), lifecycle(input, item, 'item.completed', 'completed', event)];
  item.terminal = true;
  input.state.carried.steps.delete(openCodeStepKey(input.context.nativeSessionId, part));
  input.state.content.delete(part);
  const pieces = PIECES.get(input.state.content) ?? new Map<string, number>();
  PIECES.set(input.state.content, pieces);
  pieces.set(part, (pieces.get(part) ?? 1) + 1);
  return outputs;
}

/**
 * OpenCode ended a part with text that does not extend what streamed (it rewrote the part): the streamed item stays as
 * published, and OpenCode's text is published whole, through the guard, as the next item of the same kind. The
 * protocol has no field for a text item's final value.
 */
function endedDifferently(input: ContentInput, part: string, kind: Kind, ended: string, event: OpenCodeEvent): AgentProviderOutput[] {
  const itemId = openCodeItemId(input.context, kind, `${pieceOf(input, part)}:ended`);
  const item: OpenCodeContentState = { itemId, kind, step: newStep(kind, itemId), reference: itemId, terminal: true };
  receive(item.step, ended);
  item.step.final = digestOf(ended);
  input.state.content.set(part, item);
  const released = release(input, item, ended, event, true);
  if (kind === 'assistant_message' && input.state.agent === 'plan') input.state.planText = item.step.plan;
  return [lifecycle(input, item, 'item.started', 'in_progress', event, true), ...released,
    lifecycle(input, item, 'item.completed', 'completed', event, true)];
}

/**
 * Parts OpenCode never reported ended, at the end of a turn or operation, or of a subagent's own execution. A
 * subagent's part outlives a turn whose execution OpenCode ended while the connection stays (`continuing`): OpenCode
 * keeps running subagents in the background, so this turn's item ends as its segment of the part, and the part, its
 * held tail included, continues in the next turn's item. Every other part ends here, never as completed: a part an
 * earlier turn carried gets this turn's item first, then its held tail is resolved and its item ends at the closure's
 * status.
 */
export function completeOpenCodeContent(input: ContentInput & { readonly closedBy: OpenCodeClosure; readonly continuing?: boolean }): readonly AgentProviderOutput[] {
  const carried = input.continuing === true && input.context.boundSessionId !== undefined;
  const outputs: AgentProviderOutput[] = [];
  const prefix = openCodeStepKey(input.context.nativeSessionId, '');
  if (!carried) {
    for (const [key, step] of [...input.state.carried.steps]) {
      if (key.startsWith(prefix)) outputs.push(...itemFor(input, key.slice(prefix.length), step.kind).opened);
    }
  }
  for (const [part, item] of input.state.content) {
    if (item.terminal) continue;
    item.terminal = true;
    if (!carried) {
      const { seam } = item.step;
      item.step.seam = '';
      outputs.push(...release(input, item, seam, undefined, true));
      input.state.carried.steps.delete(`${prefix}${part}`);
    }
    outputs.push(lifecycle(input, item, 'item.completed', carried ? 'completed' : openCodeClosedStatus(input.closedBy)));
  }
  return outputs;
}
