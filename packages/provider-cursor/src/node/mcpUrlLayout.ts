// ------------------------------------------------------------------------------------------------
//                mcpUrlLayout.ts - Locate the URL fields a substituted MCP value occupies
// ------------------------------------------------------------------------------------------------

export type UrlField = 'scheme' | 'userinfo' | 'host' | 'port' | 'path' | 'query' | 'fragment';
export type RawSpan = { readonly from: number; readonly to: number };
export type RawCharacter = { readonly index: number; readonly char: string };
export type UrlLayout = {
  readonly scheme: string;
  readonly special: boolean;
  readonly fields: Partial<Record<UrlField, RawSpan>>;
  readonly characters: (span: RawSpan | undefined) => readonly RawCharacter[];
  readonly kept: (index: number) => boolean;
  readonly fieldOf: (index: number) => UrlField | undefined;
  readonly labels: readonly RawSpan[];
  readonly escapes: readonly (readonly [number, number, number])[];
};

const specialSchemes = new Set(['http', 'https', 'ws', 'wss', 'ftp', 'file']);
export const cursorHostSeparators = new Set(['.', '．', '。', '｡']);

// A scan over URL text whose step does not move forward ends attribution, and
// the caller protects every field the value reaches instead.
export class CursorUrlScanStalled extends Error {}
export function advanced(from: number, to: number) {
  if (to <= from) throw new CursorUrlScanStalled(`URL scan made no progress at ${from}`);
  return to;
}

// Only field boundaries are located here, after the parser's own trimming and
// tab and newline removal. The parser itself still produces every compared URL.
export function cursorMcpUrlLayout(raw: string): UrlLayout {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end--;
  const kept: number[] = [];
  for (let index = start; index < end; index++) if (!'\t\n\r'.includes(raw[index]!)) kept.push(index);
  const text = kept.map((index) => raw[index]).join('');
  const span = (from: number, to: number) => from < to ? { from: kept[from]!, to: kept[to - 1]! + 1 } : undefined;
  const characters = (field: RawSpan | undefined) => field
    ? kept.filter((index) => index >= field.from && index < field.to).map((index) => ({ index, char: raw[index]! })) : [];
  const fields: Partial<Record<UrlField, RawSpan>> = {};
  const colon = text.indexOf(':');
  const scheme = colon > 0 && /^[a-z][a-z\d+.-]*$/iu.test(text.slice(0, colon)) ? text.slice(0, colon).toLowerCase() : '';
  const keptIndices = new Set(kept);
  const escapes: (readonly [number, number, number])[] = [];
  for (let index = 0; index + 2 < text.length; index++) {
    if (text[index] === '%' && /^[\da-f]{2}$/iu.test(text.slice(index + 1, index + 3))) escapes.push([kept[index]!, kept[index + 1]!, kept[index + 2]!]);
  }
  const result = (special: boolean): UrlLayout => {
    const labels: RawSpan[] = [];
    let label: RawCharacter[] = [];
    const close = (at: number) => {
      labels.push({ from: label[0]?.index ?? at, to: label.length ? label.at(-1)!.index + 1 : at });
      label = [];
    };
    for (const character of characters(fields.host)) {
      if (cursorHostSeparators.has(character.char)) close(character.index);
      else label.push(character);
    }
    if (fields.host) close(fields.host.to);
    const fieldOf = (index: number) => (Object.entries(fields) as [UrlField, RawSpan | undefined][])
      .find(([, field]) => field && index >= field.from && index < field.to)?.[0];
    return { scheme, special, fields, characters, kept: (index) => keptIndices.has(index), fieldOf, labels, escapes };
  };
  if (!scheme) {
    fields.path = span(0, text.length);
    return result(false);
  }
  fields.scheme = span(0, colon + 1);
  const special = specialSchemes.has(scheme);
  const delimiters = special ? '/\\?#' : '/?#';
  let cursor = colon + 1;
  if (special || text.startsWith('//', cursor)) {
    while (cursor < text.length && (text[cursor] === '/' || (special && text[cursor] === '\\'))) cursor++;
    let authorityEnd = cursor;
    while (authorityEnd < text.length && !delimiters.includes(text[authorityEnd]!)) authorityEnd++;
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
  const query = text.indexOf('?', cursor);
  const fragment = text.indexOf('#', cursor);
  const pathEnd = [query, fragment].filter((index) => index >= 0).reduce((a, b) => Math.min(a, b), text.length);
  fields.path = span(cursor, pathEnd);
  if (query >= 0 && (fragment < 0 || query < fragment)) fields.query = span(query, fragment >= 0 ? fragment : text.length);
  if (fragment >= 0) fields.fragment = span(fragment, text.length);
  return result(special);
}

export function touchedUrlFields(layout: UrlLayout, offset: number, end: number) {
  return new Set(Object.entries(layout.fields).filter(([, field]) => field && field.from < end && offset < field.to)
    .map(([name]) => name as UrlField));
}

// The span of a derived URL that the value could have reached: every field it
// touched and the URL inherits, from the first present to the last. A derived
// path inherits only what follows its constant well-known prefix.
export function reachableUrlSpan(url: URL, touched: ReadonlySet<UrlField>, constantPath?: string) {
  const href = url.href;
  if (!url.host || !href.startsWith(url.protocol + '//')) return touched.size ? href : '';
  const userinfo = url.username.length + (url.password ? url.password.length + 1 : 0);
  const hostStart = url.protocol.length + 2 + (url.username || url.password ? userinfo + 1 : 0);
  const portEnd = hostStart + url.hostname.length + (url.port ? url.port.length + 1 : 0);
  const pathEnd = portEnd + url.pathname.length;
  const queryEnd = pathEnd + url.search.length;
  const spans: [UrlField, number, number][] = [
    ['scheme', 0, url.protocol.length], ['userinfo', url.protocol.length + 2, url.protocol.length + 2 + userinfo],
    ['host', hostStart, hostStart + url.hostname.length], ['port', hostStart + url.hostname.length, portEnd],
    ['path', portEnd + (constantPath?.length ?? 0), pathEnd], ['query', pathEnd, queryEnd], ['fragment', queryEnd, href.length],
  ];
  const present = spans.filter(([field, from, to]) => touched.has(field) && to > from);
  if (!present.length) return '';
  return href.slice(Math.min(...present.map(([, from]) => from)), Math.max(...present.map(([, , to]) => to)));
}
