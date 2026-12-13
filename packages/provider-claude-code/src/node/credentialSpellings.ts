/** A spelling of a decoded string, with its UTF-16 boundaries in the written text. */
export interface CredentialSpelling {
  readonly text: string;
  readonly offsets: readonly number[];
}

type Encoding = 'json' | 'percent' | 'query';


/** Bytes consumed by one WHATWG UTF-8 output unit, including a replacement for an incomplete sequence. */
function utf8Width(bytes: readonly number[], start: number): number {
  const first = bytes[start]!;
  if (first < 0xc2 || first > 0xf4) return 1;
  const width = first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
  const min = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
  const max = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
  let used = 1;
  for (; used < width; used++) {
    const next = bytes[start + used];
    if (next === undefined || next < (used === 1 ? min : 0x80) || next > (used === 1 ? max : 0xbf)) break;
  }
  return used;
}

/** Trace the form decoder's forgiving percent escapes and UTF-8 replacement characters back to the query bytes. */
function queryOffsets(decoded: string, written: string): number[] {
  const bytes: number[] = [];
  const ends: number[] = [];
  for (const { 0: unit, index } of written.matchAll(/%[\da-f]{2}|[\s\S]/giu)) {
    const end = index + unit.length;
    const encoded = unit.length === 3 ? [parseInt(unit.slice(1), 16)] : Buffer.from(unit === '+' ? ' ' : unit);
    for (const byte of encoded) {
      bytes.push(byte);
      ends.push(end);
    }
  }
  const offsets = [0];
  let from = 0;
  for (const point of decoded) {
    if (point.length === 2) offsets.push(offsets.at(-1)!);
    from += utf8Width(bytes, from);
    offsets.push(ends[from - 1]!);
  }
  return offsets;
}

/** Read the written units of a spelling, retaining the exact escape spelling at each boundary. */
export function credentialSpelling(decoded: string, written: string, encoding: Encoding): CredentialSpelling | undefined {
  if (written === decoded) return undefined;
  if (encoding === 'query') {
    return new URLSearchParams(`v=${written}`).get('v') === decoded
      ? { text: written, offsets: queryOffsets(decoded, written) } : undefined;
  }
  try {
    const value: unknown = encoding === 'json' ? JSON.parse(`"${written}"`) : decodeURIComponent(written);
    if (value !== decoded) return undefined;
  } catch {
    return undefined;
  }
  let at = 0;
  if (encoding === 'json') {
    // The spelling walk reaches this: own-property creation alone, so the host's prototypes never change what it finds.
    const ends = bare<Record<number, number>>({ 0: 0 });
    let count = 1;
    const units = /\\(?:u[\da-fA-F]{4}|[\s\S])|[\s\S]/gu;
    for (let unit = units.exec(written); unit; unit = units.exec(written)) {
      const length = unit[0].length;
      if (!unit[0].startsWith('\\') && length === 2) ends[count++] = at + 1;
      at += length;
      ends[count++] = at;
    }
    return { text: written, offsets: ownArray(count, (index) => ends[index]!) };
  }
  const offsets = [0];
  for (const point of decoded) {
    const escaped = written[at] === '%';
    if (point.length === 2) offsets.push(escaped ? at : at + 1);
    at += escaped ? 3 * Buffer.byteLength(point) : point.length;
    offsets.push(at);
  }
  return { text: written, offsets };
}

export function sliceCredentialSpelling(spelling: CredentialSpelling, from: number, to: number): CredentialSpelling {
  const start = spelling.offsets[from]!;
  return {
    text: spelling.text.slice(start, spelling.offsets[to]),
    offsets: spelling.offsets.slice(from, to + 1).map((offset) => offset - start),
  };
}

export function composeCredentialSpelling(inner: CredentialSpelling, outer: CredentialSpelling): CredentialSpelling {
  return { text: outer.text, offsets: inner.offsets.map((offset) => outer.offsets[offset]!) };
}

const jsonFields = new WeakMap<object, Map<string, CredentialSpelling>>();

/** A null-prototype record of `fields`. */
function bare<Fields extends object>(fields: Fields): Fields {
  return Object.assign(Object.create(null) as Fields, fields);
}

/** An array of `length` values `at` gives, made by own-property creation alone. */
function ownArray<Value>(length: number, at: (index: number) => Value): Value[] {
  return Array.from(bare({ length }), (_, index) => at(index));
}

/** A container the walk is in, below the one it is in; each field is the literal's own, so writing one never reaches a prototype. */
type JsonFrame = { readonly array: boolean; readonly owner: object | undefined; readonly outer: JsonFrame | undefined; index: number; key: string | undefined };

const JSON_TOKEN = /"(?:[^"\\]+|\\[\s\S])*"|[{}\[\]:,]|[^{}\[\]:, "\r\n\t]+/gu;

function ownValue(owner: object | undefined, key: string | undefined): unknown {
  return owner && key !== undefined ? Object.getOwnPropertyDescriptor(owner, key)?.value : undefined;
}

function recordJsonSpelling(owner: object, key: string, token: string): void {
  const raw = token.slice(1, -1);
  if (raw.includes('\\')) {
    const value = ownValue(owner, key);
    if (typeof value === 'string' && raw !== JSON.stringify(value).slice(1, -1)) {
      const spelling = credentialSpelling(value, raw, 'json');
      if (spelling) {
        retainFieldSpelling(owner, key, spelling);
        return;
      }
    }
  }
  jsonFields.get(owner)?.delete(key);
}

/** A number literal whose `String()` differs (an integer beyond 2^53, an exponent, a trailing zero) keeps the literal as written. */
function recordJsonLiteral(owner: object, key: string, token: string): void {
  const value = ownValue(owner, key);
  if (typeof value !== 'number' || token === String(value)) {
    jsonFields.get(owner)?.delete(key);
    return;
  }
  const length = String(value).length;
  retainFieldSpelling(owner, key, { text: token, offsets: ownArray(length + 1, (index) => index < length ? Math.min(index, token.length) : token.length) });
}

/** Only these sources hold a number literal whose `String()` can differ from it. */
const LOOSE_NUMBER = /\d[.eE]|\d{16}|-0(?![\d.])/u;

/**
 * Traverse the validated source without a recursive reviver, which rejects deeply nested JSON. The walk, and the records
 * `recordCredentialJsonSpellings` keeps of it, read only their objects' own properties and create properties only on objects they
 * made (literals, null-prototype records, `Array.from` of a null-prototype array-like), iterating with `exec`, `next` and
 * `forEach` rather than the iterator protocol: on a host whose built-in functions are unmodified, what they find depends on the
 * text alone, whatever properties the host adds to its prototypes or whichever parents it gives them (parsedJson.ts).
 */
export function parseCredentialJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if ((!text.includes('\\') && !LOOSE_NUMBER.test(text)) || parsed === null || typeof parsed !== 'object') return parsed;
  const tokens = new RegExp(JSON_TOKEN);
  let frame: JsonFrame | undefined;
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const token = match[0];
    const key = frame?.array ? String(frame.index) : frame?.key;
    switch (token[0]) {
      case '{':
      case '[': {
        const child = frame ? ownValue(frame.owner, key) : parsed;
        const array = token === '[';
        const owner = child !== null && typeof child === 'object' && Array.isArray(child) === array ? child : undefined;
        // A later occurrence of a duplicate property owns the parsed subtree.
        if (owner) jsonFields.delete(owner);
        frame = { array, owner, outer: frame, index: 0, key: undefined };
        break;
      }
      case '}':
      case ']':
        frame = frame?.outer;
        break;
      case ',':
        if (frame?.array) frame.index++;
        else if (frame) frame.key = undefined;
        break;
      case '"':
        if (frame && !frame.array && key === undefined) {
          frame.key = token.includes('\\') ? JSON.parse(token) as string : token.slice(1, -1);
        } else if (frame?.owner && key !== undefined) recordJsonSpelling(frame.owner, key, token);
        break;
      default:
        if (frame?.owner && key !== undefined && /^-?\d/u.test(token)) recordJsonLiteral(frame.owner, key, token);
    }
  }
  return parsed;
}

/**
 * Where a parsed document's field spellings are: for each object or array on the way to one that has spellings, its children's
 * records by key, and its own spellings. Null-prototype records holding `Map`s, so no write or read of them reaches a prototype.
 */
export type CredentialJsonSpellings = { children: Map<string, CredentialJsonSpellings>; spellings: Map<string, CredentialSpelling> | undefined };

/** A document nested deeper than this is never recorded (a copy of it is never kept). */
const RECORD_DEPTH = 256;
/** What an object or an array weighs in a record's size beyond its values. */
const RECORD_NODE = 8;

const copiedSpelling = (spelling: CredentialSpelling): CredentialSpelling =>
  ({ text: spelling.text, offsets: ownArray(spelling.offsets.length, (index) => spelling.offsets[index]!) });

type Visit = { owner: object; key: string; parent: Visit | undefined; depth: number; record: CredentialJsonSpellings | undefined; next: Visit | undefined };

/**
 * The spellings of a document `parseCredentialJson` gave, by path, and its size (its values, its spellings' offsets and
 * `RECORD_NODE` for each object or array): undefined past `limit` or `RECORD_DEPTH` levels. It reads own properties only, and each
 * cost is charged before what it pays for is made (an array's whole length before its elements are read, a nested object's
 * `RECORD_NODE` before it is queued, a spelling's offsets before its copy), so a document past the limit is left as soon as that
 * is known.
 */
export function recordCredentialJsonSpellings(document: object, limit = Infinity):
  Readonly<{ spellings: CredentialJsonSpellings | undefined; size: number }> | undefined {
  let size = RECORD_NODE;
  if (size > limit) return undefined;
  let root: CredentialJsonSpellings | undefined;
  const recordOf = (visit: Visit): CredentialJsonSpellings => {
    if (visit.record) return visit.record;
    const record = bare({ children: new Map<string, CredentialJsonSpellings>(), spellings: undefined as Map<string, CredentialSpelling> | undefined });
    if (visit.parent) recordOf(visit.parent).children.set(visit.key, record);
    else root = record;
    visit.record = record;
    return record;
  };
  let pending: Visit | undefined = bare<Visit>({ owner: document, key: '', parent: undefined, depth: 1, record: undefined, next: undefined });
  while (pending) {
    const visit: Visit = pending;
    pending = visit.next;
    const { owner } = visit;
    if (Array.isArray(owner) && size + owner.length > limit) return undefined;
    const keys = Object.keys(owner);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      const value = ownValue(owner, key);
      const object = value !== null && typeof value === 'object';
      size += object ? 1 + RECORD_NODE : 1;
      if (size > limit || (object && visit.depth >= RECORD_DEPTH)) return undefined;
      if (object) pending = bare<Visit>({ owner: value, key, parent: visit, depth: visit.depth + 1, record: undefined, next: pending });
    }
    const fields = jsonFields.get(owner);
    if (!fields) continue;
    const spellings = new Map<string, CredentialSpelling>();
    const entries = fields.entries();
    for (let entry = entries.next(); !entry.done; entry = entries.next()) {
      const spelling = entry.value[1];
      size += spelling.offsets.length;
      if (size > limit) return undefined;
      spellings.set(entry.value[0], copiedSpelling(spelling));
    }
    recordOf(visit).spellings = spellings;
  }
  return { spellings: root, size };
}

/** Gives a copy of the document its spellings, each copied, finding each owner by own properties only. */
export function restoreCredentialJsonSpellings(document: object, record: CredentialJsonSpellings): void {
  if (record.spellings) {
    const fields = new Map<string, CredentialSpelling>();
    record.spellings.forEach((spelling, key) => fields.set(key, copiedSpelling(spelling)));
    jsonFields.set(document, fields);
  }
  record.children.forEach((child, key) => {
    const value = ownValue(document, key);
    if (value !== null && typeof value === 'object') restoreCredentialJsonSpellings(value, child);
  });
}

function retainFieldSpelling(owner: object, key: string, spelling: CredentialSpelling): void {
  const fields = jsonFields.get(owner);
  if (fields) fields.set(key, spelling);
  else jsonFields.set(owner, new Map<string, CredentialSpelling>().set(key, spelling));
}

export function credentialFieldSpelling(owner: object | undefined, key: string | number): CredentialSpelling | undefined {
  const spelling = owner && jsonFields.get(owner)?.get(String(key));
  if (spelling) return spelling;
  // `String([value])` is the element's own text, so a one-element array keeps that element's spelling.
  const value = ownValue(owner, String(key));
  return Array.isArray(value) && value.length === 1 ? credentialFieldSpelling(value, 0) : undefined;
}

/** Carry a field's spelling when constructing a view of that same field. */
export function copyCredentialFieldSpelling(source: object | undefined, target: object, key: string): void {
  const spelling = credentialFieldSpelling(source, key);
  if (spelling) retainFieldSpelling(target, key, spelling);
}

export function jsonCredentialSpellings(value: string, written?: CredentialSpelling): CredentialSpelling[] {
  const canonical = credentialSpelling(value, JSON.stringify(value).slice(1, -1), 'json');
  return [...(written ? [written] : []), ...(canonical ? [canonical] : [])];
}
