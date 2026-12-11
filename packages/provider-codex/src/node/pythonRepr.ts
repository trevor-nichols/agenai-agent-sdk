// ------------------------------------------------------------------------------------------------
//                pythonRepr.ts - json.loads' values in document order, and what str(), repr() and quote_plus make of them - Dependencies: pythonUnicode.generated
// ------------------------------------------------------------------------------------------------

import { CPYTHON_ASSIGNED_NONPRINTABLE, CPYTHON_PRINTABLE } from './pythonUnicode.generated.js';

/** A value as `json.loads` builds it, with the text the document writes it as. */
export type PythonNode =
  | { readonly kind: 'str'; readonly value: string; readonly raw: string }
  | { readonly kind: 'int' | 'float' | 'constant'; readonly text: string; readonly raw: string }
  | { readonly kind: 'list'; readonly items: readonly PythonNode[]; readonly raw: string }
  | { readonly kind: 'dict'; readonly entries: ReadonlyMap<string, PythonNode>; readonly raw: string };

const SPACE = /[ \t\n\r]*/y;
const STRING = /"(?:[^"\\]|\\[\s\S])*"/y;
const SCALAR = /-?Infinity|NaN|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][-+]?\d+)?/y;
const CONSTANTS: Readonly<Record<string, string>> = { true: 'True', false: 'False', null: 'None', NaN: 'nan', Infinity: 'inf', '-Infinity': '-inf' };

/**
 * A document `json.loads` accepts, as its C scanner builds it: a dict keeps each key at its first position with its last
 * value, as `PyDict_SetItem` does, and a number with a fraction or an exponent is a float.
 */
export function pythonDocument(text: string): PythonNode {
  let at = 0;
  const take = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const match = pattern.exec(text);
    if (match === null) throw new SyntaxError('Not a Python JSON document');
    at = pattern.lastIndex;
    return match[0];
  };
  const value = (): PythonNode => {
    take(SPACE);
    const start = at;
    const open = text[at];
    if (open === '{' || open === '[') {
      at++;
      const entries = new Map<string, PythonNode>();
      const items: PythonNode[] = [];
      take(SPACE);
      if (text[at] === (open === '{' ? '}' : ']')) at++;
      else do {
        if (open === '{') {
          take(SPACE);
          const key = JSON.parse(take(STRING)) as string;
          take(SPACE);
          at++;
          entries.set(key, value());
        } else items.push(value());
        take(SPACE);
      } while (text[at++] === ',');
      const raw = text.slice(start, at);
      return open === '{' ? { kind: 'dict', entries, raw } : { kind: 'list', items, raw };
    }
    if (open === '"') {
      const raw = take(STRING);
      return { kind: 'str', value: JSON.parse(raw) as string, raw };
    }
    const raw = take(SCALAR);
    if (Object.hasOwn(CONSTANTS, raw)) return { kind: raw === 'NaN' || raw.endsWith('Infinity') ? 'float' : 'constant', text: CONSTANTS[raw]!, raw };
    if (!/[.eE]/u.test(raw)) return { kind: 'int', text: BigInt(raw).toString(), raw };
    return { kind: 'float', text: pythonFloatText(Number(raw)), raw };
  };
  const root = value();
  take(SPACE);
  if (at !== text.length) throw new SyntaxError('Not a Python JSON document');
  return root;
}

/** `repr(float)`: the shortest round-trip digits, fixed from 1e-4 up to 1e16, otherwise with a signed two-digit exponent. */
export function pythonFloatText(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  if (value === 0) return Object.is(value, -0) ? '-0.0' : '0.0';
  const [mantissa, power] = value.toExponential().split('e') as [string, string];
  const exponent = Number(power);
  const sign = value < 0 ? '-' : '';
  const digits = mantissa.replace(/[-.]/gu, '');
  if (exponent < -4 || exponent >= 16) {
    return sign + digits[0] + (digits.length > 1 ? '.' + digits.slice(1) : '') + 'e' + (exponent < 0 ? '-' : '+')
      + String(Math.abs(exponent)).padStart(2, '0');
  }
  if (exponent < 0) return sign + '0.' + '0'.repeat(-exponent - 1) + digits;
  return sign + digits.slice(0, exponent + 1).padEnd(exponent + 1, '0') + '.' + (digits.slice(exponent + 1) || '0');
}

// ------------------------------------------------------------------------------------------------
//                str() and repr()
// ------------------------------------------------------------------------------------------------

function decodeRanges(encoded: string): readonly (readonly [number, number])[] {
  let previous = 0x7f;
  return encoded.split(',').map((part) => {
    const [gap, length] = part.split('.').map((digits) => Number.parseInt(digits, 36)) as [number, number];
    const start = previous + gap + 1;
    previous = start + length;
    return [start, previous] as const;
  });
}
const PRINTABLE = decodeRanges(CPYTHON_PRINTABLE);
const ASSIGNED_NONPRINTABLE = decodeRanges(CPYTHON_ASSIGNED_NONPRINTABLE);
const within = (ranges: readonly (readonly [number, number])[], point: number): boolean => {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = ranges[middle]!;
    if (point < start) high = middle - 1;
    else if (point > end) low = middle + 1;
    else return true;
  }
  return false;
};
/** This runtime's own `str.isprintable`, for code points the tables' Unicode version had not assigned. */
const RUNTIME_NONPRINTABLE = /^[\p{C}\p{Z}]$/u;

/** How `unicode_repr` writes one code point: as itself or as `\x`, `\u` or `\U` with lowercase hex digits. */
function escapedPoint(point: number): string {
  const hex = point.toString(16);
  return point <= 0xff ? '\\x' + hex.padStart(2, '0') : point <= 0xffff ? '\\u' + hex.padStart(4, '0') : '\\U' + hex.padStart(8, '0');
}

interface Repr { text: string; later: string; dependent: boolean }

/** `repr(str)`: single quotes unless only single quotes occur; `later` prints what Unicode assigned after the tables'. */
function stringRepr(value: string, into: Repr): void {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const both = (text: string) => { into.text += text; into.later += text; };
  both(quote);
  for (const character of value) {
    const point = character.codePointAt(0)!;
    if (character === quote || character === '\\') both('\\' + character);
    else if (character === '\t') both('\\t');
    else if (character === '\n') both('\\n');
    else if (character === '\r') both('\\r');
    else if (point < 0x20 || point === 0x7f) both(escapedPoint(point));
    else if (point < 0x7f || within(PRINTABLE, point)) both(character);
    else if (within(ASSIGNED_NONPRINTABLE, point) || RUNTIME_NONPRINTABLE.test(character)) both(escapedPoint(point));
    else {
      into.text += escapedPoint(point);
      into.later += character;
      into.dependent = true;
    }
  }
  both(quote);
}

function nodeRepr(node: PythonNode, into: Repr): void {
  const both = (text: string) => { into.text += text; into.later += text; };
  if (node.kind === 'str') return stringRepr(node.value, into);
  if (node.kind !== 'list' && node.kind !== 'dict') return both(node.text);
  both(node.kind === 'list' ? '[' : '{');
  let first = true;
  for (const [key, child] of node.kind === 'list' ? node.items.map((item) => [undefined, item] as const) : node.entries) {
    if (!first) both(', ');
    first = false;
    if (key !== undefined) {
      stringRepr(key, into);
      both(': ');
    }
    nodeRepr(child, into);
  }
  both(node.kind === 'list' ? ']' : '}');
}

/**
 * `str()` of a decoded value, as `urlencode` and `"%s"` send it. A list or dict is its `repr`, whose printable characters
 * depend on the consumer's Unicode version only for code points Unicode 13.0 had not assigned: then both spellings come
 * back, with `dependent` set.
 */
export function pythonStr(node: PythonNode): { readonly texts: readonly string[]; readonly dependent: boolean } {
  if (node.kind === 'str') return { texts: [node.value], dependent: false };
  const into: Repr = { text: '', later: '', dependent: false };
  nodeRepr(node, into);
  return { texts: into.dependent ? [into.text, into.later] : [into.text], dependent: into.dependent };
}

// ------------------------------------------------------------------------------------------------
//                quote_plus
// ------------------------------------------------------------------------------------------------

/** `urllib.parse._ALWAYS_SAFE`: letters, digits and `_.-~`. */
const ALWAYS_SAFE = /^[A-Za-z0-9_.~-]$/u;
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * `quote_plus(text)`, as `urlencode` spells a form value: its UTF-8 bytes, safe bytes as they are, a space as `+`, every
 * other byte as `%XX`. Each UTF-16 unit of `text` maps to the span it became. A lone surrogate makes the encoding raise.
 */
export function pythonQuotePlus(text: string): { readonly text: string; readonly offsets: readonly { start: number; end: number }[] } | undefined {
  if (LONE_SURROGATE.test(text)) return undefined;
  let encoded = '';
  const offsets: { start: number; end: number }[] = [];
  for (const character of text) {
    const start = encoded.length;
    if (character === ' ') encoded += '+';
    else if (ALWAYS_SAFE.test(character)) encoded += character;
    else for (const byte of Buffer.from(character, 'utf8')) encoded += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    const span = { start, end: encoded.length };
    for (let unit = 0; unit < character.length; unit++) offsets.push(span);
  }
  return { text: encoded, offsets };
}

/** `base64.b64encode(("%s:%s" % (user, password)).encode())`, or undefined where the encoding raises. */
export function pythonBasic(user: string, password: string): string | undefined {
  const pair = user + ':' + password;
  return LONE_SURROGATE.test(pair) ? undefined : Buffer.from(pair, 'utf8').toString('base64');
}
