import { openCodeSliceSpelling } from './credentialForms.js';
import type { OpenCodeCredentialSpelling } from './credentialNames.js';
import type { OpenCodeCredentialObservation, OpenCodeWrittenCredential } from './credentialSources.js';
import type { OpenCodeConfigurationSpellings } from './configurationSpellings.js';
import { openCodeProjectOrigin, type OpenCodeValueOrigin } from './credentialValue.js';

type UrlQuerySource = 'configuredUrlQuery' | 'rawUrlQuery';
export const openCodeParsedUrl = (value: string): URL | undefined => URL.parse(value) ?? undefined;

export const openCodePercentDecoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** A successful percent decoding, indexed by UTF-16 boundaries of the decoded value. */
export function openCodePercentSpelling(text: string, decodedValue: string): OpenCodeWrittenCredential<'percent'> {
  const offsets = [0];
  let at = 0;
  for (const character of decodedValue) {
    at += text !== decodedValue && text[at] === '%' ? 3 * Buffer.byteLength(character) : character.length;
    if (character.length === 2) offsets.push(at);
    offsets.push(at);
  }
  return { text, offsets, encoding: 'percent' };
}

/** Map a decoded userinfo password through its percent encoding and enclosing JSON string. */
export function openCodeProxyJsonSpellings(outer: readonly OpenCodeWrittenCredential<'json'>[], span: readonly [number, number],
  password: OpenCodeWrittenCredential<'percent'>): OpenCodeWrittenCredential<'json'>[] {
  return outer.map((spelling) => {
    const slice = openCodeSliceSpelling(spelling, ...span);
    return { ...slice, encoding: 'json', offsets: password.offsets.map((offset) => slice.offsets[offset]!) };
  });
}

type ProxyPassword = Readonly<{
  value: string;
  span: readonly [start: number, end: number];
  written: OpenCodeWrittenCredential<'percent'>;
  spellings: readonly OpenCodeWrittenCredential<'percent'>[];
}>;

const SPECIAL_PROXY_SCHEMES = new Set(['ftp:', 'http:', 'https:', 'ws:', 'wss:']);

/** Locate userinfo in the accepted URL's input as the WHATWG authority state reads it. */
function passwordSpan(text: string, special: boolean): readonly [number, number] {
  const start = text.indexOf(':') + 1;
  const authority = special ? /^[\/\\]*/u.exec(text.slice(start))![0].length + start : start + 2;
  const tail = text.slice(authority);
  const end = tail.search(special ? /[/?#\\]/u : /[/?#]/u);
  const userinfo = (end === -1 ? tail : tail.slice(0, end)).lastIndexOf('@');
  return [authority + tail.indexOf(':') + 1, authority + userinfo];
}

/** The input offsets of the serialized userinfo, also when malformed percent escapes prevent decoding. */
function serializedOffsets(input: string, serialized: string): number[] {
  const offsets = [0];
  let at = 0;
  for (const character of input) {
    const width = serialized.startsWith(character, offsets.length - 1) ? character.length : 3 * Buffer.byteLength(character);
    for (let unit = 1; unit < width; unit += 1) offsets.push(at);
    at += character.length;
    offsets.push(at);
  }
  return offsets;
}

/** Return the accepted URL's password, projected to the corresponding input span. */
export function openCodeProxyPassword(input: string, parsed: URL): ProxyPassword | undefined {
  if (!parsed.password) return undefined;
  const leading = /^[\u0000-\u0020]*/u.exec(input)![0].length;
  const source = input.slice(leading);
  const normalized = source.replace(/[\t\r\n]/gu, '');
  const [start, end] = passwordSpan(normalized, SPECIAL_PROXY_SCHEMES.has(parsed.protocol));
  const original = source === normalized ? undefined : [...source.matchAll(/[^\t\r\n]/g)].map(({ index }) => index);
  const from = original ? original[start - 1]! + 1 : start;
  const to = original ? original[end]! : end;
  const span = [leading + from, leading + to] as const;
  const password = normalized.slice(start, end).toWellFormed();
  const serialized = parsed.password;
  const value = openCodePercentDecoded(serialized);
  const canonical = openCodePercentSpelling(serialized, value);
  const offsets = serializedOffsets(password, serialized);
  const written: OpenCodeWrittenCredential<'percent'> = {
    text: input.slice(...span),
    encoding: 'percent',
    offsets: canonical.offsets.map((offset) => {
      const index = offsets[offset]!;
      if (!original || index === 0) return index;
      const boundary = index === password.length ? to : original[start + index - 1]! + 1;
      return boundary - from;
    }),
  };
  return { value, span, written, spellings: [
    ...serialized === value ? [] : [canonical],
    ...written.text === serialized || written.text === value ? [] : [written],
  ] };
}
function escapedByte(text: string, offset: number): number | undefined {
  const unit = text.slice(offset, offset + 3);
  return /^%[\da-f]{2}$/iu.test(unit) ? Number.parseInt(unit.slice(1), 16) : undefined;
}

/** The UTF-8 bytes a form decoder consumes together, including an invalid continuation's preceding prefix. */
function escapedWidth(text: string, at: number, lead: number): number {
  const length = lead >= 0xc2 && lead <= 0xdf ? 2 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1;
  let bytes = 1;
  for (; bytes < length; bytes += 1) {
    const next = escapedByte(text, at + bytes * 3);
    const first = bytes === 1;
    const low = first && lead === 0xe0 ? 0xa0 : first && lead === 0xf0 ? 0x90 : 0x80;
    const high = first && lead === 0xed ? 0x9f : first && lead === 0xf4 ? 0x8f : 0xbf;
    if (next === undefined || next < low || next > high) break;
  }
  return bytes * 3;
}

/** A URL query uses form decoding, including plus as space. Record the source boundary of each decoded unit. */
function querySpelling(text: string, value: string): OpenCodeWrittenCredential<'percent'> | undefined {
  const normalized = text.replace(/[\t\r\n]/gu, '');
  if (new URLSearchParams(`value=${normalized}`).get('value') !== value) return undefined;
  const original = normalized === text ? undefined : [...text.matchAll(/[^\t\r\n]/g)].map(({ index }) => index);
  const offsets = [0];
  let at = 0;
  for (const character of value) {
    const byte = escapedByte(normalized, at);
    at += byte === undefined ? character.length : escapedWidth(normalized, at, byte);
    const end = at === normalized.length ? text.length : original ? original[at - 1]! + 1 : at;
    if (character.length === 2) offsets.push(end);
    offsets.push(end);
  }
  return at === normalized.length ? { text, offsets, encoding: 'percent' } : undefined;
}

/** The exact bytes URLSearchParams puts in a form field, with offsets back into its value. */
export function openCodeFormSpelling(value: string): OpenCodeWrittenCredential<'percent'> | undefined {
  const text = new URLSearchParams({ value }).toString().slice('value='.length);
  if (text === value) return undefined;
  const spelling = querySpelling(text, value.toWellFormed());
  return spelling && { ...spelling, exactOnly: true };
}

/** Query values, with their exact URL and outer file spellings. The surrounding URL remains a separate value. */
export function openCodeUrlQueryValues(url: string, parsed: URL, outer: readonly OpenCodeWrittenCredential<'json' | 'ini'>[] = []) {
  const start = url.indexOf('?');
  const end = url.indexOf('#');
  if (start < 0 || !parsed.search) return [];
  const query = end < 0 ? url.slice(start + 1).replace(/[\u0000-\u0020]+$/u, '') : url.slice(start + 1, end);
  const pairs = parsed.searchParams.entries();
  return [...query.matchAll(/[^&]+/gu)].flatMap((entry) => {
    if (!entry[0].replace(/[\t\r\n]/gu, '')) return [];
    const pair = pairs.next().value;
    const equals = entry[0].indexOf('=');
    if (equals < 0 || !pair) return [];
    const [name, value] = pair;
    const raw = entry[0].slice(equals + 1);
    const from = start + 1 + entry.index + equals + 1;
    const written = querySpelling(raw, value);
    const spellings: OpenCodeWrittenCredential[] = [];
    if (written) {
      if (raw !== value) spellings.push(written);
      for (const spelling of outer) {
        spellings.push({ ...openCodeUrlQueryOuter(written, from, spelling), encoding: spelling.encoding });
      }
    }
    return [{ name, value, spellings, written, from, to: from + raw.length }];
  });
}

export function openCodeUrlQueryOuter(written: OpenCodeCredentialSpelling, from: number, outer: OpenCodeCredentialSpelling): OpenCodeCredentialSpelling {
  const field = openCodeSliceSpelling(outer, from, from + written.text.length);
  return { text: field.text, offsets: written.offsets.map((offset) => field.offsets[offset]!) };
}

/** In a routing URL, only credential-bearing query names contribute a value. */
export function openCodeUrlQueryEntries(source: UrlQuerySource, url: unknown,
  spellings?: readonly OpenCodeWrittenCredential<'json' | 'ini'>[], parsed?: URL,
  npmReference?: (value: string, span: readonly [number, number], written?: OpenCodeCredentialSpelling)
    => Readonly<{ referenceText: string; spelling?: OpenCodeWrittenCredential<'json' | 'ini'> }>,
  origin?: OpenCodeValueOrigin | 'ambiguous', authored?: OpenCodeConfigurationSpellings): OpenCodeCredentialObservation[] {
  if (typeof url !== 'string') return [];
  const accepted = parsed ?? openCodeParsedUrl(url);
  if (!accepted) return [];
  return openCodeUrlQueryValues(url, accepted, spellings).flatMap(({ name, value, spellings, written, from, to }): OpenCodeCredentialObservation[] => {
    const npm = npmReference?.(value, [from, to], written);
    const entry = { name, mode: 'entry', nameKind: /^sig$/i.test(name) ? 'query' : undefined, npmReferenceText: npm?.referenceText } as const;
    const spans = origin === 'ambiguous' || origin === undefined ? origin : openCodeProjectOrigin(origin, from, to, written) ?? [];
    for (const spelling of authored?.get(value) ?? []) {
      if (!spellings.some(({ text, encoding }) => text === spelling.text && encoding === spelling.encoding)) spellings.push(spelling);
    }
    return source === 'rawUrlQuery'
      ? [{ source: 'rawUrlQuery', value, entry, origin: spans, spellings: spellings.filter((spelling): spelling is OpenCodeWrittenCredential<'json' | 'percent'> => spelling.encoding !== 'ini') }]
      : [{ source, value, entry, origin: spans,
        spellings: npm?.spelling ? [...spellings, npm.spelling] : spellings }];
  });
}
