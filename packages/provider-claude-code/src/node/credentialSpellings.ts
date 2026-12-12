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
  const offsets = [0];
  let at = 0;
  if (encoding === 'json') {
    for (const unit of written.matchAll(/\\(?:u[\da-fA-F]{4}|[\s\S])|[\s\S]/gu)) {
      const length = unit[0].length;
      if (!unit[0].startsWith('\\') && length === 2) offsets.push(at + 1);
      at += length;
      offsets.push(at);
    }
  } else {
    for (const point of decoded) {
      const escaped = written[at] === '%';
      if (point.length === 2) offsets.push(escaped ? at : at + 1);
      at += escaped ? 3 * Buffer.byteLength(point) : point.length;
      offsets.push(at);
    }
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

type JsonFrame =
  | { readonly kind: 'array'; readonly owner: object | undefined; index: number }
  | { readonly kind: 'object'; readonly owner: object | undefined; key?: string };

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
  retainFieldSpelling(owner, key, { text: token, offsets: Array.from({ length: length + 1 }, (_, index) => index < length ? Math.min(index, token.length) : token.length) });
}

/** Only these sources hold a number literal whose `String()` can differ from it. */
const LOOSE_NUMBER = /\d[.eE]|\d{16}|-0(?![\d.])/u;

/** Traverse the validated source without a recursive reviver, which rejects deeply nested JSON. */
export function parseCredentialJson(text: string): unknown {
  const parsed: unknown = JSON.parse(text);
  if ((!text.includes('\\') && !LOOSE_NUMBER.test(text)) || parsed === null || typeof parsed !== 'object') return parsed;
  const stack: JsonFrame[] = [];
  for (const { 0: token } of text.matchAll(JSON_TOKEN)) {
    const frame = stack.at(-1);
    const key = frame?.kind === 'array' ? String(frame.index) : frame?.key;
    switch (token[0]) {
      case '{':
      case '[': {
        const child = frame ? ownValue(frame.owner, key) : parsed;
        const array = token === '[';
        const owner = child !== null && typeof child === 'object' && Array.isArray(child) === array ? child : undefined;
        // A later occurrence of a duplicate property owns the parsed subtree.
        if (owner) jsonFields.delete(owner);
        stack.push(array ? { kind: 'array', owner, index: 0 } : { kind: 'object', owner });
        break;
      }
      case '}':
      case ']':
        stack.pop();
        break;
      case ',':
        if (frame?.kind === 'array') frame.index++;
        else if (frame) delete frame.key;
        break;
      case '"':
        if (frame?.kind === 'object' && key === undefined) {
          frame.key = token.includes('\\') ? JSON.parse(token) as string : token.slice(1, -1);
        } else if (frame?.owner && key !== undefined) recordJsonSpelling(frame.owner, key, token);
        break;
      default:
        if (frame?.owner && key !== undefined && /^-?\d/u.test(token)) recordJsonLiteral(frame.owner, key, token);
    }
  }
  return parsed;
}

function retainFieldSpelling(owner: object, key: string, spelling: CredentialSpelling): void {
  const fields = jsonFields.get(owner);
  if (fields) fields.set(key, spelling);
  else jsonFields.set(owner, new Map([[key, spelling]]));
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
