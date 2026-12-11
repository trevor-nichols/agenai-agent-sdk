import { isIP } from 'node:net';

import { codexAsciiLower, codexSchemeWord, codexTrimCredential } from './credentialNames.js';
import { codexDecodeComponent } from './credentialPercent.js';
import { CODEX_CREDENTIAL_SOURCES } from './credentialSources.js';
import { codexUrlSpans } from './credentialSpellings.js';

const AUTHORITY_CHARACTERS = /^[A-Za-z0-9._~!$&'()*+,;=:%@[\]-]+$/u;
const PATH_CHARACTERS = /^[\x21\x22\x24-\x3b\x3d\x40-\x5f\x61-\u{10ffff}]*$/u;
const QUERY_CHARACTERS = /^[\x21\x24-\x3b\x3d\x3f-\u{10ffff}]*$/u;

/** Rust's http::uri::Authority validates URI bytes and delimiters without converting the hostname. */
function isHttpAuthority(text: string): boolean {
  if (!AUTHORITY_CHARACTERS.test(text) || text.endsWith('@')) return false;
  let colons = 0;
  let percent = false;
  let bracket: 'absent' | 'open' | 'closed' = 'absent';
  for (const char of text) {
    switch (char) {
      case ':':
        if (++colons > 8) return false;
        break;
      case '[':
        if (percent || bracket !== 'absent') return false;
        bracket = 'open';
        break;
      case ']':
        if (bracket !== 'open') return false;
        bracket = 'closed';
        colons = 0;
        percent = false;
        break;
      case '@':
        colons = 0;
        percent = false;
        break;
      case '%': percent = true; break;
    }
  }
  return bracket !== 'open' && colons <= 1 && !percent;
}

function isHttpSuffix(suffix: string): boolean {
  const beforeFragment = suffix.split('#', 1)[0]!;
  const query = beforeFragment.indexOf('?');
  const path = query < 0 ? beforeFragment : beforeFragment.slice(0, query);
  return beforeFragment.isWellFormed() && PATH_CHARACTERS.test(path)
    && (query < 0 || QUERY_CHARACTERS.test(beforeFragment.slice(query + 1)));
}

type PasswordSpan = NonNullable<NonNullable<ReturnType<typeof codexUrlSpans>>['password']>;

interface ProxyUserinfo {
  readonly user: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
}

const schemePattern = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//u;
const isHttp = (scheme: string | undefined) => scheme === undefined || ['http', 'https'].includes(codexAsciiLower(scheme));

/** http 1.4.0 parses the authority separately from the path and query. */
function httpProxyParts(text: string) {
  if (Buffer.byteLength(text) > 65_534) return undefined;
  const prefix = schemePattern.exec(text);
  const scheme = prefix?.[1];
  const start = prefix?.[0].length ?? 0;
  const afterScheme = text.slice(start);
  const authority = afterScheme.split(/[/?#]/u, 1)[0]!;
  const suffix = afterScheme.slice(authority.length);
  if (!isHttpAuthority(authority) || (scheme === undefined ? suffix !== '' : !isHttpSuffix(suffix))) return undefined;
  return { scheme, start, authority };
}

function userinfo(authority: string, at: number, start: number): ProxyUserinfo | undefined {
  const colon = authority.indexOf(':');
  if (colon < 0 || colon + 1 >= at) return undefined;
  return { user: authority.slice(0, colon), raw: authority.slice(colon + 1, at), start: start + colon + 1, end: start + at };
}

function basicToken(user: string, password: string): string | undefined {
  const trimmed = codexTrimCredential(password).text;
  if (password.length < CODEX_CREDENTIAL_SOURCES.proxyPassword.minimum || trimmed === '' || codexSchemeWord(trimmed)) return undefined;
  return Buffer.from(user + ':' + password, 'utf8').toString('base64');
}

interface ProxyReading {
  readonly password: PasswordSpan;
  readonly basic?: string;
}

function hyperProxy(text: string): ProxyReading | undefined {
  const uri = httpProxyParts(text);
  if (!uri) return undefined;
  const { scheme, authority, start } = uri;
  const http = isHttp(scheme);
  if (!http && !/^(?:socks4a?|socks5h?)$/u.test(scheme!)) return undefined;
  const at = authority.indexOf('@');
  const auth = userinfo(authority, at, start);
  if (!auth || !isHttpAuthority(authority.slice(at + 1))) return undefined;
  const decoded = codexDecodeComponent(auth.raw, 'lossy-percent');
  const basic = http ? basicToken(codexDecodeComponent(auth.user, 'lossy-percent').text, decoded.text) : undefined;
  return { password: { start: auth.start, end: auth.end, decoded }, ...(basic === undefined ? {} : { basic }) };
}

/** Reqwest retries an opaque URL or a relative input with an HTTP prefix. */
function reqwestProxyUrl(text: string, url: URL | null) {
  if (url?.host) return { url, prefix: '' };
  const input = text.replace(/^[\u0000-\u0020]+|[\t\r\n]/gu, '');
  if (url === null && /^[A-Za-z][A-Za-z0-9+.-]*:/u.test(input)) return undefined;
  const prefix = 'http://';
  const parsed = URL.parse(prefix + text);
  return parsed?.host ? { url: parsed, prefix } : undefined;
}

function websocketProxy(text: string): ProxyReading | undefined {
  const uri = httpProxyParts(text);
  if (!uri) return undefined;
  const { scheme, authority, start } = uri;
  const http = scheme !== undefined && codexAsciiLower(scheme) === 'http';
  if (!http && scheme !== 'socks5' && scheme !== 'socks5h') return undefined;
  const at = authority.lastIndexOf('@');
  const auth = userinfo(authority, at, start);
  if (!auth || !isHttpAuthority(authority.slice(at + 1))) return undefined;
  // Both pinned tungstenite forks reject a malformed escape or non-UTF-8 bytes.
  try {
    const user = decodeURIComponent(auth.user);
    const password = decodeURIComponent(auth.raw);
    const decoded = codexDecodeComponent(auth.raw, 'lossy-percent');
    const basic = http ? basicToken(user, password) : undefined;
    return { password: { start: auth.start, end: auth.end, decoded }, ...(basic === undefined ? {} : { basic }) };
  } catch {
    return undefined;
  }
}

function ramaLabel(name: Buffer, start: number, stop: number): boolean {
  if (start >= stop || stop - start > 63 || name[start] === 0x2d || name[stop - 1] === 0x2d) return false;
  for (let index = start; index < stop; ++index) {
    const unit = name[index]!;
    if (!(unit >= 0x30 && unit <= 0x39 || unit >= 0x41 && unit <= 0x5a || unit >= 0x61 && unit <= 0x7a
      || unit === 0x5f || unit === 0x2d)) return false;
  }
  return true;
}

/** Rama 0.3.0-alpha.4's Domain scanner, including its offset past an empty edge label. */
function ramaDomain(host: string): boolean {
  const name = Buffer.from(host, 'utf8');
  if (name.length === 0 || name.length > 253) return false;
  let start = 0;
  let nonempty = 0;
  if (name[0] === 0x2a) {
    if (name.length <= 2 || name[1] !== 0x2e) return false;
    start = 2;
    nonempty = 1;
  }
  let index = start;
  for (; index < name.length; ++index) {
    if (name[index] !== 0x2e) continue;
    if (start === index) {
      if (index !== 0 && index !== name.length - 1) return false;
      start = index + 2;
      continue;
    }
    if (!ramaLabel(name, start, index)) return false;
    start = index + 1;
    ++nonempty;
  }
  return start === index ? nonempty > 0 : ramaLabel(name, start, index);
}

// Rust's Ipv6Addr rejects interface scope IDs, which node:net admits.
const ramaIPv6 = (text: string) => !text.includes('%') && isIP(text) === 6;

/** Rama's Authority checks the final colon before resolving a domain or IP and a u16 port. */
function ramaEndpoint(authority: string, defaultPort: boolean): boolean {
  const colon = authority.lastIndexOf(':');
  if (colon < 0) return defaultPort && (isIP(authority) === 4 || ramaDomain(authority));
  const host = authority.slice(0, colon);
  const ipv6 = host.includes(':');
  if (ipv6 && !host.startsWith('[') && !host.endsWith(']')) return defaultPort && ramaIPv6(authority);
  const port = authority.slice(colon + 1);
  if (!/^\+?\d+$/u.test(port) || Number(port) > 65_535) return false;
  return ipv6 ? host.startsWith('[') && host.endsWith(']') && ramaIPv6(host.slice(1, -1)) : isIP(host) === 4 || ramaDomain(host);
}

/** The managed network proxy trims the value and Rama keeps its first pair literally. */
function ramaProxy(text: string): ProxyReading | undefined {
  // The first colon can introduce a scheme only within Rama's 512-byte scan window.
  const colon = text.slice(0, 512).indexOf(':');
  const scheme = colon >= 0 && text.startsWith('://', colon) && Buffer.byteLength(text.slice(0, colon)) < 512;
  if (scheme && colon !== 0 && !isHttp(text.slice(0, colon))) return undefined;
  const start = scheme ? colon + 3 : 0;
  const authority = text.slice(start);
  const at = authority.indexOf('@');
  const auth = userinfo(authority, at, start);
  if (!auth || auth.user.length === 0 || !ramaEndpoint(authority.slice(at + 1), scheme)) return undefined;
  const basic = basicToken(auth.user, auth.raw);
  return { password: { start: auth.start, end: auth.end, literal: true },
    ...(basic === undefined ? {} : { basic }) };
}

/** Project spans from a serialized-input reader back to the environment value. */
function shiftPassword(password: PasswordSpan, offset: number): PasswordSpan {
  const { start, end, compact } = password;
  return { ...password, start: start + offset, end: end + offset,
    ...(compact === undefined ? {} : { compact: { ...compact, positions: compact.positions.map((position) => position + offset) } }) };
}

/** Linux rewrites a sandbox child's loopback host and port through the URL crate. */
function rewrittenLoopbackPassword(text: string, offset: number): PasswordSpan | undefined {
  const prefix = text.includes('://') ? '' : 'http://';
  const candidate = prefix + text;
  const url = URL.parse(candidate);
  if (url?.hostname !== 'localhost' && url?.hostname !== '127.0.0.1') return undefined;
  if (url.port === '0') return undefined;
  const password = codexUrlSpans(candidate)?.password;
  return password === undefined ? undefined : shiftPassword(password, offset - prefix.length);
}

/** Union of the authored spans and the Basic pairs Codex's proxy consumers use. */
export function codexProxyCredentials(value: string, native: boolean): { passwords: PasswordSpan[]; basics: string[] } {
  const whatwg = codexUrlSpans(value, true)?.password;
  const passwords = whatwg === undefined ? [] : [whatwg];
  if (!native) return { passwords, basics: [] };
  const basics = new Set<string>();
  const learn = (reading: ProxyReading | undefined, offset = 0) => {
    if (!reading) return;
    passwords.push(shiftPassword(reading.password, offset));
    if (reading.basic !== undefined) basics.add(reading.basic);
  };

  learn(hyperProxy(value));
  const trimmed = codexTrimCredential(value);
  learn(ramaProxy(trimmed.text), trimmed.start);
  learn(websocketProxy(trimmed.text), trimmed.start);
  if (trimmed.text !== value || !value.includes('://')) {
    const rewritten = rewrittenLoopbackPassword(trimmed.text, trimmed.start);
    if (rewritten !== undefined) passwords.push(rewritten);
  }

  const url = URL.parse(value);
  const viaReqwest = reqwestProxyUrl(value, url);
  if (viaReqwest !== undefined) {
    const serialized = hyperProxy(viaReqwest.url.href);
    if (serialized?.basic !== undefined) basics.add(serialized.basic);
    const authored = viaReqwest.prefix === '' ? whatwg : codexUrlSpans(viaReqwest.prefix + value)?.password;
    if (serialized !== undefined && authored !== undefined) {
      const span = shiftPassword(authored, -viaReqwest.prefix.length);
      const raw = span.compact?.text ?? value.slice(span.start, span.end);
      passwords.push({ ...span, decoded: codexDecodeComponent(raw, 'lossy-percent') });
    }
  }
  if (url?.protocol === 'https:') {
    const port = url.port || '443';
    url.protocol = 'http:';
    url.port = port;
  }
  const websocket = url === null ? undefined : websocketProxy(url.href);
  if (websocket?.basic !== undefined) basics.add(websocket.basic);

  return { passwords, basics: [...basics] };
}
