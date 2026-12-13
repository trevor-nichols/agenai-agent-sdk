// ------------------------------------------------------------------------------------------------
//                fittedPositions.ts - Where a built value holds fitted text: the type carried past construction, by position (item 6)
// ------------------------------------------------------------------------------------------------

import { createAgentEventOutput } from '@agen-ai/agent-runtime';

import { isOpenCodeFittedText, type OpenCodeFittedText } from './fittedText.js';

/** A position in a built value: its keys and indexes from the value, joined by `/`. */
export type OpenCodePath = string;
export type OpenCodeFittedPositions = ReadonlyMap<OpenCodePath, OpenCodeFittedText>;

/**
 * A value as the provider builds it: fitted text wherever a published string will be. Building a protocol value (an
 * event, a catalog, a node) replaces each with its text and records where it lay on the built value, which a later
 * guard reads by position, never by what a string says.
 */
export type OpenCodeDraft<T> = T extends string ? (string extends T ? string | OpenCodeFittedText : T)
  : T extends readonly (infer E)[] ? readonly OpenCodeDraft<E>[]
    : T extends (...args: never[]) => unknown ? T
      : T extends object ? { [K in keyof T]: OpenCodeDraft<T[K]> } : T;

const positions = new WeakMap<object, OpenCodeFittedPositions>();

export const openCodePath = (path: OpenCodePath, key: string | number): OpenCodePath => (path ? `${path}/${key}` : String(key));

const plain = (value: object) => {
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
};

type Settled = Readonly<{ value: unknown; fitted: Map<OpenCodePath, OpenCodeFittedText> }>;

/**
 * `draft` with each fitted text replaced by its text, and where each lay (from `base`). Each object rebuilt on the way
 * holds its own positions too, so a guard handed part of the value (a request, an interaction) reads them from it.
 */
export function openCodeSettleDraft<T>(draft: OpenCodeDraft<T> | T, base: OpenCodePath = ''): Readonly<{ value: T; fitted: Map<OpenCodePath, OpenCodeFittedText> }> {
  const walk = (value: unknown, depth: number): Settled => {
    if (isOpenCodeFittedText(value)) return { value: value.text, fitted: new Map([['', value]]) };
    const none: Settled = { value, fitted: new Map() };
    if (value === null || typeof value !== 'object' || depth > 64 || (!Array.isArray(value) && !plain(value))) return none;
    const fitted = new Map<OpenCodePath, OpenCodeFittedText>();
    const settle = (key: string | number, entry: unknown) => {
      const child = walk(entry, depth + 1);
      for (const [path, text] of child.fitted) fitted.set(path ? openCodePath(String(key), path) : String(key), text);
      return child.value;
    };
    const next = Array.isArray(value) ? value.map((entry: unknown, index) => settle(index, entry))
      : Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, settle(key, entry)]));
    if (!fitted.size) return none;
    return { value: openCodeHoldFitted(next, fitted), fitted };
  };
  const settled = walk(draft, 0);
  const fitted = new Map([...settled.fitted].map(([path, text]) => [path ? openCodePath(base, path) : base, text] as const));
  return { value: settled.value as T, fitted };
}

/** Records that `value` holds `fitted`, by position from `value`; the same `value` back. */
export function openCodeHoldFitted<T>(value: T, fitted: OpenCodeFittedPositions | undefined): T {
  if (fitted?.size && value !== null && typeof value === 'object') positions.set(value, fitted);
  return value;
}

/** The fitted text `root` holds at `path`, while that position still holds its text; undefined for any other string. */
export function openCodeFittedAt(root: unknown, path: OpenCodePath, text: string): OpenCodeFittedText | undefined {
  const known = root !== null && typeof root === 'object' ? positions.get(root)?.get(path) : undefined;
  return known?.text === text ? known : undefined;
}

/** What `root` holds, by position: carried when a value is rebuilt with the same shape. */
export const openCodeFittedOf = (root: unknown): OpenCodeFittedPositions | undefined =>
  (root !== null && typeof root === 'object' ? positions.get(root) : undefined);

/** `from`'s positions under `prefix`, re-rooted under `into` (a payload moved into another event, a part guarded alone). */
export function openCodeMoveFitted(from: OpenCodeFittedPositions | undefined, prefix: OpenCodePath, into: OpenCodePath): Map<OpenCodePath, OpenCodeFittedText> {
  const moved = new Map<OpenCodePath, OpenCodeFittedText>();
  for (const [path, fitted] of from ?? []) {
    const rest = path === prefix ? '' : prefix === '' ? path : path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : undefined;
    if (rest !== undefined) moved.set(rest ? openCodePath(into, rest) : into, fitted);
  }
  return moved;
}

/** An event output whose event holds the fitted text `from` holds: the protocol's parse copies the event. */
export function openCodeEventOutput(event: unknown, wrappers?: Parameters<typeof createAgentEventOutput>[1], from: unknown = event) {
  const output = createAgentEventOutput(event, wrappers);
  openCodeHoldFitted(output.event, openCodeFittedOf(from));
  return output;
}

const children = (value: unknown, depth: number): readonly (readonly [string | number, unknown])[] | undefined =>
  value === null || typeof value !== 'object' || depth > 64 || (!Array.isArray(value) && !plain(value)) ? undefined
    : Array.isArray(value) ? value.map((entry: unknown, index) => [index, entry] as const) : Object.entries(value);

/** Whether a built value, or one inside `value`, holds fitted text. */
export function openCodeHoldsFitted(value: unknown, depth = 0): boolean {
  if (openCodeFittedOf(value)?.size) return true;
  return (children(value, depth) ?? []).some(([, entry]) => openCodeHoldsFitted(entry, depth + 1));
}

/**
 * `value` with the fitted text each built value in it holds rechecked (`recheck`, with the credentials known now), by
 * position, and every other string as it is: an identifier is never fitted here. The same `value` when nothing changed.
 */
export function openCodeRecheckBuilt<T>(value: T, recheck: (fitted: OpenCodeFittedText) => OpenCodeFittedText): T {
  const walk = (current: unknown, path: OpenCodePath, held: Map<OpenCodePath, OpenCodeFittedText> | undefined, depth: number): unknown => {
    const own = openCodeFittedOf(current);
    const rechecked = own ? new Map(own) : held;
    const at = own ? '' : path;
    if (typeof current === 'string') {
      const known = held?.get(path);
      if (known?.text !== current) return current;
      const next = recheck(known);
      held!.set(path, next);
      return next.text;
    }
    const entries = children(current, depth);
    if (!entries) return current;
    const next = entries.map(([key, entry]) => [key, walk(entry, openCodePath(at, key), rechecked, depth + 1)] as const);
    if (next.every(([, entry], index) => entry === entries[index]![1])) return current;
    const copy = Array.isArray(current) ? next.map(([, entry]) => entry) : Object.fromEntries(next);
    if (Object.isFrozen(current)) Object.freeze(copy);
    return own ? openCodeHoldFitted(copy, rechecked) : copy;
  };
  return walk(value, '', undefined, 0) as T;
}

/** A protocol value built from `draft` (by a parse that keeps its shape), holding its fitted text by position. */
export function openCodeBuilt<T, R>(draft: OpenCodeDraft<T> | T, build: (value: T) => R): R {
  const settled = openCodeSettleDraft<T>(draft);
  return openCodeHoldFitted(build(settled.value), settled.fitted);
}
