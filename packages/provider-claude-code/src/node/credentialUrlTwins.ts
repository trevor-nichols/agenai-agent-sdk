// ------------------------------------------------------------------------------------------------
//                credentialUrlTwins.ts - Same-shape twins of a URL, for the forms the parser makes of a value in it (checklist 6)
// ------------------------------------------------------------------------------------------------
// A value a reference put into a URL is found in each text Claude Code builds from that URL by building
// the same text from a twin: the URL with only the value's letters and digits changed. The twin keeps
// every class the WHATWG parser treats specially, so the parser does to it what it does to the original:
// hex letters stay hex letters (an escape stays an escape), a partly supplied escape keeps its meaning, a
// punycode label keeps its `xn--`, a port stays a non-default port in range (a default port stays what it
// is), an IPv4 address keeps each part's range and radix, its digits read as the parser reads them (a
// fullwidth digit is a digit), and an IPv6 piece stays zero or non-zero. Several twins are tried; the
// caller uses the first whose text keeps the original's structure, only to find which units the value
// supplies (credentialUrlUnits.ts).

import { isIPv4 } from 'node:net';

type Span = Readonly<{ from: number; to: number }>;
export type ClaudeCodeUrlField = 'scheme' | 'userinfo' | 'host' | 'port' | 'path' | 'query' | 'fragment';
type Field = ClaudeCodeUrlField;
type Character = Readonly<{ index: number; char: string }>;

export interface ClaudeCodeUrlLayout {
  readonly scheme: string;
  readonly special: boolean;
  readonly fields: Readonly<Partial<Record<Field, Span>>>;
  readonly characters: (span: Span | undefined) => readonly Character[];
}

const SPECIAL = new Set(['http', 'https', 'ws', 'wss', 'ftp', 'file']);
const DEFAULT_PORTS: Readonly<Record<string, number>> = { http: 80, https: 443, ws: 80, wss: 443, ftp: 21 };
const VARIANTS = 4;

/** Where each field of `raw` lies, after the parser's own trimming and its removal of tabs and newlines (the parser parses the rest). */
export function claudeCodeUrlLayout(raw: string): ClaudeCodeUrlLayout {
  let [start, end] = [0, raw.length];
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end--;
  const kept: number[] = [];
  for (let index = start; index < end; index++) if (!'\t\n\r'.includes(raw[index]!)) kept.push(index);
  const text = kept.map((index) => raw[index]).join('');
  const span = (from: number, to: number): Span | undefined => (from < to ? { from: kept[from]!, to: kept[to - 1]! + 1 } : undefined);
  const characters = (field: Span | undefined) => (field
    ? kept.filter((index) => index >= field.from && index < field.to).map((index) => ({ index, char: raw[index]! })) : []);
  const fields: Partial<Record<Field, Span>> = {};
  const colon = text.indexOf(':');
  const scheme = colon > 0 && /^[a-z][a-z\d+.-]*$/iu.test(text.slice(0, colon)) ? text.slice(0, colon).toLowerCase() : '';
  if (!scheme) return { scheme, special: false, fields: { path: span(0, text.length) }, characters };
  fields.scheme = span(0, colon + 1);
  const special = SPECIAL.has(scheme);
  let cursor = colon + 1;
  if (special || text.startsWith('//', cursor)) {
    while (cursor < text.length && (text[cursor] === '/' || (special && text[cursor] === '\\'))) cursor++;
    let authorityEnd = cursor;
    while (authorityEnd < text.length && !(special ? '/\\?#' : '/?#').includes(text[authorityEnd]!)) authorityEnd++;
    const at = text.lastIndexOf('@', authorityEnd - 1);
    const hostStart = at >= cursor ? at + 1 : cursor;
    if (at >= cursor) fields.userinfo = span(cursor, at);
    let hostEnd = hostStart;
    if (text[hostStart] === '[') {
      const close = text.indexOf(']', hostStart);
      hostEnd = close >= 0 && close < authorityEnd ? close + 1 : authorityEnd;
    }
    while (hostEnd < authorityEnd && text[hostEnd] !== ':') hostEnd++;
    fields.host = span(hostStart, hostEnd);
    if (hostEnd < authorityEnd) fields.port = span(hostEnd + 1, authorityEnd);
    cursor = authorityEnd;
  }
  const [query, fragment] = [text.indexOf('?', cursor), text.indexOf('#', cursor)];
  fields.path = span(cursor, [query, fragment].filter((at) => at >= 0).reduce((a, b) => Math.min(a, b), text.length));
  if (query >= 0 && (fragment < 0 || query < fragment)) fields.query = span(query, fragment >= 0 ? fragment : text.length);
  if (fragment >= 0) fields.fragment = span(fragment, text.length);
  return { scheme, special, fields, characters };
}

/** The fields of `layout` that `[from, to)` touches. */
export const claudeCodeUrlFieldsTouched = (layout: ClaudeCodeUrlLayout, from: number, to: number): ReadonlySet<Field> =>
  new Set((Object.entries(layout.fields) as [Field, Span | undefined][]).filter(([, field]) => field && field.from < to && from < field.to)
    .map(([name]) => name));

function letterTwin(character: string, variant: number): string {
  const lower = character.toLowerCase();
  const code = lower.charCodeAt(0);
  const twin = code <= 102 ? ['badcfe', 'bcdefa', 'defabc', 'fabcde'][variant]![code - 97]!
    : String.fromCharCode(103 + ((code - 103 + [10, 1, 7, 13][variant]!) % 20));
  return character === lower ? twin : twin.toUpperCase();
}

const FULLWIDTH = 0xfee0;
const isFullwidth = (character: string) => /^[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]$/u.test(character);
/** The character the parser reads `character` as: a fullwidth letter, digit or full stop as its ASCII twin. */
const plain = (character: string) => (isFullwidth(character) || character === '\uFF0E' ? String.fromCharCode(character.charCodeAt(0) - FULLWIDTH)
  : '\u3002\uFF61'.includes(character) ? '.' : character);
/** `digit` written as wide as `like`. */
const asWide = (digit: string, like: string) => (isFullwidth(like) ? String.fromCharCode(digit.charCodeAt(0) + FULLWIDTH) : digit);

/**
 * Another character of the same class: an ASCII letter (hex stays hex), a digit, either fullwidth, or a Unicode letter or digit of
 * the same byte length.
 */
function characterTwin(character: string, variant: number): string {
  if (/^[a-z]$/iu.test(character)) return letterTwin(character, variant);
  if (/^\d$/u.test(character)) return String((Number(character) + [1, 9, 5, 3][variant]!) % 10);
  if (isFullwidth(character)) return asWide(characterTwin(plain(character), variant), character);
  const category = [/^\p{Ll}$/u, /^\p{Lu}$/u, /^\p{Lt}$/u, /^\p{Lm}$/u, /^\p{Lo}$/u, /^\p{Nd}$/u].find((pattern) => pattern.test(character));
  if (!category) return character;
  const point = character.codePointAt(0)!;
  const offsets = [1, -1, 2, -2, 3, -3, 4, -4];
  for (const offset of [...offsets.slice(variant * 2), ...offsets.slice(0, variant * 2)]) {
    const other = String.fromCodePoint(point + offset);
    if (category.test(other) && Buffer.byteLength(other) === Buffer.byteLength(character)
      && other.normalize('NFKC').toLowerCase() !== character.normalize('NFKC').toLowerCase()) return other;
  }
  return character;
}

/** A run of escapes with each decoded character changed, re-encoded; a run that is not UTF-8 is kept. */
function escapeTwin(run: string, variant: number): string {
  let decoded: string;
  try { decoded = decodeURIComponent(run); } catch { return run; }
  let [offset, twin] = [0, ''];
  for (const character of decoded) {
    const width = Buffer.byteLength(character) * 3;
    const other = characterTwin(character, variant);
    twin += other === character ? run.slice(offset, offset + width)
      : [...Buffer.from(other)].map((byte) => `%${byte.toString(16).padStart(2, '0').toUpperCase()}`).join('');
    offset += width;
  }
  return twin;
}

type Digit = Character & Readonly<{ owned: boolean; plain: string }>;
type NumberRule = Readonly<{ limit: number; excluded?: number; firstNonZero?: boolean; zero?: boolean }>;
const STEPS: Readonly<Record<number, readonly number[]>> = { 8: [7, 1, 3, 5], 10: [9, 1, 3, 7], 16: [15, 1, 3, 5] };

/** New digits for the value's positions of a number, keeping its range, radix and any value the parser treats specially. */
function fitNumber(digits: readonly Digit[], base: number, rule: NumberRule, variant: number, choices: Map<number, string>): boolean {
  if (digits.length === 0) return true;
  const step = STEPS[base]![variant]!;
  const options = digits.map(({ plain: char, owned }, position) => {
    const original = parseInt(char, base);
    const others = owned ? Array.from({ length: base - 1 }, (_, k) => (original + (k + 1) * step) % base) : [];
    return [...others, original].filter((value) => !(rule.firstNonZero && position === 0 && digits.length > 1 && value === 0));
  });
  const least = options.map((values) => Math.min(...values));
  const rest = least.map((_, position) => least.slice(position + 1).reduce((total, value) => total * base + value, 0));
  const picked: number[] = [];
  let budget = 50_000;
  const search = (position: number, total: number): boolean => {
    if (--budget < 0) return false;
    if (position === digits.length) return total <= rule.limit && total !== rule.excluded && (rule.zero === undefined || (total === 0) === rule.zero);
    for (const value of options[position]!) {
      const next = total * base + value;
      if (next * base ** (digits.length - position - 1) + rest[position]! > rule.limit) continue;
      picked[position] = value;
      if (search(position + 1, next)) return true;
    }
    return false;
  };
  if (!search(0, 0)) return false;
  for (const [position, { index, char, owned }] of digits.entries()) {
    if (!owned) continue;
    const digit = picked[position]!.toString(base);
    choices.set(index, asWide(char === char.toUpperCase() ? digit.toUpperCase() : digit, char));
  }
  return true;
}

function ipv4(host: readonly Digit[], variant: number, choices: Map<number, string>): boolean {
  const parts: Digit[][] = [[]];
  for (const character of host) if (character.plain === '.') parts.push([]); else parts.at(-1)!.push(character);
  if (parts.length > 1 && parts.at(-1)!.length === 0) parts.pop();
  return parts.length <= 4 && parts.every((part, index) => {
    if (part.length === 0) return false;
    const limit = index < parts.length - 1 ? 255 : 256 ** (5 - parts.length) - 1;
    if (/^0x/iu.test(part.map(({ plain: char }) => char).join(''))) return fitNumber(part.slice(2), 16, { limit }, variant, choices);
    if (part.length > 1 && part[0]!.plain === '0') return fitNumber(part.slice(1), 8, { limit }, variant, choices);
    return fitNumber(part, 10, { limit, firstNonZero: true }, variant, choices);
  });
}

function ipv6(host: readonly Digit[], variant: number, choices: Map<number, string>): boolean {
  const lastColon = host.findLastIndex(({ char }) => char === ':');
  const tail = host.slice(lastColon + 1, -1);
  const dotted = tail.some(({ char }) => char === '.');
  for (const { index, char, owned } of dotted ? host.slice(0, lastColon + 1) : host) {
    if (!owned || !/^[1-9a-f]$/iu.test(char)) continue;
    const digit = '123456789abcdef'[('123456789abcdef'.indexOf(char.toLowerCase()) + [1, 7, 4, 11][variant]!) % 15]!;
    choices.set(index, char === char.toUpperCase() ? digit.toUpperCase() : digit);
  }
  if (!dotted) return true;
  const octets: Digit[][] = [[]];
  for (const character of tail) if (character.char === '.') octets.push([]); else octets.at(-1)!.push(character);
  return octets.every((octet) => fitNumber(octet, 10, { limit: 255, firstNonZero: true, zero: octet.every(({ char }) => char === '0') }, variant, choices));
}

/** The digits of the port and of an address, chosen so the number keeps its meaning; undefined when no choice keeps it. */
function numeric(layout: ClaudeCodeUrlLayout, url: URL, owned: (index: number) => boolean, variant: number) {
  const choices = new Map<number, string>();
  const fixed = new Set<number>();
  if (!layout.special || layout.scheme === 'file') return { choices, fixed };
  const digits = (characters: readonly Character[]) => characters.map((character) => ({ ...character, plain: plain(character.char), owned: owned(character.index) }));
  const port = layout.characters(layout.fields.port);
  if (port.length > 0 && port.every(({ char }) => /^\d$/u.test(char))) {
    for (const { index } of port) fixed.add(index);
    if (url.port && !fitNumber(digits(port), 10, { limit: 65_535, excluded: DEFAULT_PORTS[layout.scheme] }, variant, choices)) return undefined;
  }
  const host = layout.characters(layout.fields.host);
  const text = host.map(({ char }) => plain(char)).join('');
  const four = isIPv4(url.hostname) && /^[\da-fx.]+$/iu.test(text);
  const six = url.hostname.startsWith('[') && /^\[[\da-f:.]+\]$/iu.test(text);
  if (four || six) {
    for (const { index } of host) fixed.add(index);
    if (!(four ? ipv4 : ipv6)(digits(host), variant, choices)) return undefined;
  }
  return { choices, fixed };
}

/** Up to four twins of `raw` with only `value`'s characters (at `offset`) changed, each as the parser would treat the original. */
export function claudeCodeUrlTwins(raw: string, offset: number, value: string, url: URL, layout: ClaudeCodeUrlLayout): string[] {
  const end = offset + value.length;
  const owned = (index: number) => index >= offset && index < end;
  const schemeEnd = layout.fields.scheme?.to ?? 0;
  const frozen = new Set<number>();
  for (const { index } of raw.matchAll(/%[\da-f]{2}/giu)) {
    if (index < end && index + 3 > offset && !(index >= offset && index + 3 <= end)) for (let at = index; at < index + 3; at++) frozen.add(at);
  }
  const host = layout.characters(layout.fields.host);
  for (let start = 0; start < host.length;) {
    const next = host.findIndex(({ char }, index) => index >= start && plain(char) === '.');
    const label = host.slice(start, next < 0 ? host.length : next);
    if (/^xn--/iu.test(label.map(({ char }) => char.normalize('NFKC')).join(''))) for (const { index } of label.slice(0, 4)) frozen.add(index);
    start = next < 0 ? host.length : next + 1;
  }
  const twins: string[] = [];
  for (let variant = 0; variant < VARIANTS; variant++) {
    const digits = numeric(layout, url, owned, variant);
    if (!digits) continue;
    const twin = value.replace(/(?:%[\da-f]{2})+|[\p{L}\p{Nd}]/giu, (match: string, position: number) => {
      const index = offset + position;
      if (index < schemeEnd || frozen.has(index)) return match;
      if (digits.fixed.has(index)) return digits.choices.get(index) ?? match;
      return match.startsWith('%') ? escapeTwin(match, variant) : characterTwin(match, variant);
    });
    const candidate = raw.slice(0, offset) + twin + raw.slice(end);
    if (candidate !== raw && !twins.includes(candidate)) twins.push(candidate);
  }
  return twins;
}
