// ------------------------------------------------------------------------------------------------
//                mcpUrlCredential.ts - Attribute native MCP URL forms to the originating credential
// ------------------------------------------------------------------------------------------------

import { isIPv4 } from 'node:net';
import { cursorGenuineToken, cursorSingleToken, cursorTrimmedCredential,
  type CursorSchemeToken } from './credentialValues.js';
import { CursorUrlScanStalled, cursorMcpUrlLayout, reachableUrlSpan, touchedUrlFields, type RawCharacter, type RawSpan } from './mcpUrlLayout.js';
import { cursorMcpUrlEscapeProbes, cursorMcpUrlTwins } from './mcpUrlTwin.js';
import { cursorHost, cursorUrlUnits, type UnitSpan } from './mcpUrlUnits.js';

const resourceDiscovery = '/.well-known/oauth-protected-resource';
const authorizationDiscovery = '/.well-known/oauth-authorization-server';
const openIdDiscovery = '/.well-known/openid-configuration';

const decodeFormValue = (value: string) => new URLSearchParams('value=' + value).get('value')!;
const decodeUserinfo = (value: string) => decodeFormValue(value.replaceAll('+', '%2B').replaceAll('&', '%26'));

export function decodedCursorMcpUrlLiteral(written: string, query: boolean) {
  const retained = written.replace(/[\t\r\n]/gu, '');
  return query ? decodeFormValue(retained) : decodeUserinfo(retained);
}

// Search only at complete percent triplets and Unicode code points. At these boundaries the
// WHATWG decoder's output length is monotone, even across incomplete UTF-8 or malformed escapes.
function writtenOffsets(encoded: string, decode: (value: string) => string) {
  const offsets = [0];
  for (const unit of encoded.matchAll(/%[0-9a-f]{2}|[^]/giu)) offsets.push(unit.index + unit[0].length);
  return (decodedLength: number) => {
    let lo = 0;
    let hi = offsets.length;
    while (lo + 1 < hi) {
      const middle = Math.floor((lo + hi) / 2);
      if (decode(encoded.slice(0, offsets[middle])).length <= decodedLength) lo = middle;
      else hi = middle;
    }
    return offsets[lo]!;
  };
}

function writtenTokenRange(offset: ReturnType<typeof writtenOffsets>, token: CursorSchemeToken): CursorSchemeToken {
  const at = offset(token.at);
  return { at, count: offset(token.at + token.count) - at };
}

function urlCredentialValue(decoded: string, characters: readonly RawCharacter[], serialized: string, name?: string) {
  const encoded = characters.map(({ char }) => char).join('');
  const from = characters[0]!.index;
  const to = characters.at(-1)!.index + 1;
  const trimmed = cursorTrimmedCredential(decoded, 'javascript');
  const genuine = cursorGenuineToken(trimmed);
  const single = name === undefined ? undefined : cursorSingleToken(trimmed);
  const range = genuine ?? single;
  const decode = name === undefined ? decodeUserinfo : decodeFormValue;
  const field = { name, decoded, encoded, serialized, from, to };
  if (!range) return { ...field, scheme: undefined };
  const offset = writtenOffsets(encoded, decode);
  const serializedOffset = serialized === encoded ? offset : writtenOffsets(serialized, decode);
  const written = writtenTokenRange(offset, range);
  const end = written.at + written.count;
  return {
    ...field,
    scheme: {
      range, single: Boolean(single), tokenFloor: genuine ? 8 : 16,
      serializedRange: serializedOffset === offset ? written : writtenTokenRange(serializedOffset, range),
      writtenToken: {
        encoded: encoded.slice(written.at, end), offset: written.at, from: characters[written.at]!.index, to: characters[end - 1]!.index + 1,
      },
    },
  };
}

export function* cursorMcpUrlCredentialValues(raw: string) {
  if (!raw.includes('?') && !raw.includes('@')) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  const layout = cursorMcpUrlLayout(raw);
  if (url.password) {
    const userinfo = layout.characters(layout.fields.userinfo);
    const colon = userinfo.findIndex(({ char }) => char === ':');
    if (colon >= 0 && colon + 1 < userinfo.length) {
      yield urlCredentialValue(decodeUserinfo(url.password), userinfo.slice(colon + 1), url.password);
    }
  }
  const characters = layout.characters(layout.fields.query).slice(1);
  const query = characters.map(({ char }) => char).join('');
  // searchParams supplies the decoded bytes from the same whole-URL parse. The raw
  // spans keep the authored spelling, including a literal '%' beside valid escapes.
  const values = url.searchParams.entries();
  const serialized = url.search.slice(1).split('&').filter(Boolean).values();
  for (const match of query.matchAll(/(?:^|&)([^&]+)/gu)) {
    const entry = values.next().value;
    const printed = serialized.next().value;
    if (entry === undefined || printed === undefined) break;
    const [name, decoded] = entry;
    const equals = match[0].indexOf('=');
    if (equals < 0 || !decoded.trim()) continue;
    yield urlCredentialValue(decoded, characters.slice(match.index + equals + 1, match.index + match[0].length),
      printed.slice(printed.indexOf('=') + 1), name);
  }
}

type UrlUse = 'href' | 'expectedResource' | 'protectedResource' | 'protectedResourceFallback'
  | 'authorizationMetadata' | 'openIdMetadata' | 'restProtectedResource';

function nativeUrls(url: URL, restMcp: boolean) {
  const echoes = new Map<UrlUse, URL>([['href', url]]);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return echoes;

  // These roles follow the MCP client and REST lookup in the bundle census.
  const resource = new URL(url);
  resource.hash = '';
  const metadata = new URL(resourceDiscovery + url.pathname.replace(/\/$/u, ''), url);
  metadata.search = url.search;
  echoes.set('expectedResource', resource);
  echoes.set('protectedResource', metadata);
  echoes.set('protectedResourceFallback', new URL(resourceDiscovery, url));
  echoes.set('authorizationMetadata', new URL(authorizationDiscovery, url.origin));
  echoes.set('openIdMetadata', new URL(openIdDiscovery, url.origin));

  if (restMcp) {
    const path = url.pathname.replace(/\/+$/u, '');
    echoes.set('restProtectedResource', new URL(resourceDiscovery + path, url.origin));
  }
  return echoes;
}

function sameStructure(actual: URL, twin: URL) {
  const labels = (url: URL) => url.hostname.split('.').map((label) => label.startsWith('xn--'));
  return actual.protocol === twin.protocol
    && Boolean(actual.username) === Boolean(twin.username)
    && Boolean(actual.password) === Boolean(twin.password)
    && Boolean(actual.port) === Boolean(twin.port)
    && Boolean(actual.search) === Boolean(twin.search)
    && Boolean(actual.hash) === Boolean(twin.hash)
    && isIPv4(actual.hostname) === isIPv4(twin.hostname)
    && actual.hostname.startsWith('[') === twin.hostname.startsWith('[')
    && labels(actual).join() === labels(twin).join()
    && actual.pathname.split('/').length === twin.pathname.split('/').length;
}

function differingSpan(actual: string, other: string): UnitSpan | undefined {
  if (actual === other) return undefined;
  const shared = Math.min(actual.length, other.length);
  let from = 0;
  while (from < shared && actual[from] === other[from]) from++;
  let to = actual.length;
  let otherEnd = other.length;
  while (to > from && otherEnd > from && actual[to - 1] === other[otherEnd - 1]) { to--; otherEnd--; }
  return [from, to];
}

function constantPath(role: UrlUse, echo: URL) {
  if (role === 'href' || role === 'expectedResource') return undefined;
  return role === 'protectedResource' || role === 'restProtectedResource' ? resourceDiscovery : echo.pathname;
}

// Not URL.canParse: once Node 22 optimizes it, it rejects a flat one-byte string with a
// non-ASCII character (https://tëst.example.invalid), which the parser itself accepts.
export function parseCursorMcpUrl(input: string): URL | undefined {
  try {
    return new URL(input);
  } catch {
    return undefined;
  }
}

export function serializedCursorMcpUrlForms(raw: string, offset: number, value: string) {
  if (!value.trim()) return { forms: [], untraced: false };
  const actual = parseCursorMcpUrl(raw);
  if (!actual) return { forms: [], untraced: true };
  const restMcp = /^\/rest-mcp\/[^/]+\/mcp\/?$/u.test(actual.pathname);
  const echoes = nativeUrls(actual, restMcp);
  const end = offset + value.length;
  const whole = /^[\u0000-\u0020]*$/u.test(raw.slice(0, offset)) && /^[\u0000-\u0020]*$/u.test(raw.slice(end));
  const layout = cursorMcpUrlLayout(raw);
  // An entire substituted URL also owns the complete discovery addresses
  // built from it, even when a projection adds a well-known path.
  const forms = new Set(whole ? [...echoes.values()].map((echo) => echo.href) : []);
  const reachable = (role: UrlUse, echo: URL) => reachableUrlSpan(echo, touchedUrlFields(layout, offset, end), constantPath(role, echo));
  const overlaps = (span: RawSpan | undefined) => Boolean(span && span.from < end && offset < span.to);
  let untraced = false;
  try {
    const project = (inputs: readonly string[]) => inputs.flatMap((input) => {
      const url = parseCursorMcpUrl(input);
      return url ? [nativeUrls(url, restMcp)] : [];
    });
    const twins = project(cursorMcpUrlTwins(raw, offset, value, actual, layout));
    const probes = project(cursorMcpUrlEscapeProbes(raw, offset, end, layout));
    const host = cursorHost(layout, actual, offset, end);
    // A mapped host the value reaches is protected from its first reachable label to its last.
    untraced = host.kind === 'mapped' && !whole && overlaps(layout.fields.host);
    for (const [role, echo] of echoes) {
      const accepted = twins.map((projection) => projection.get(role))
        .filter((twin): twin is URL => twin !== undefined && sameStructure(echo, twin));
      if (!accepted.length) {
        if (whole) continue;
        // No twin keeps this structure: protect every field the value reaches.
        untraced = true;
        forms.add(reachable(role, echo));
        continue;
      }
      // Twins show which units the value supplies; the field map adds the units a
      // twin cannot vary. Each unit is masked whole, never cut at a diff edge.
      const units = cursorUrlUnits(echo, host);
      const supplied: UnitSpan[] = [];
      const add = (span: UnitSpan | undefined) => { if (span && span[1] > span[0]) supplied.push(span); };
      for (const twin of accepted) {
        const span = differingSpan(echo.href, twin.href);
        if (span) add(units.widen(...span));
      }
      if (overlaps(layout.fields.port)) add(units.port);
      if (overlaps(layout.fields.host)) add(units.address);
      for (const span of units.hostSupplied(overlaps)) add(span);
      for (const probe of probes) {
        const located = probe.get(role);
        const span = located && sameStructure(echo, located) ? differingSpan(echo.href, located.href) : undefined;
        if (span) add(units.widen(...span));
      }
      if (supplied.length) {
        forms.add(echo.href.slice(Math.min(...supplied.map(([from]) => from)), Math.max(...supplied.map(([, to]) => to))));
      }
    }
  } catch (error) {
    if (!(error instanceof CursorUrlScanStalled)) throw error;
    untraced = true;
    if (!whole) for (const [role, echo] of echoes) forms.add(reachable(role, echo));
  }
  return { forms: [...forms].filter((form) => form.length >= 8), untraced };
}
