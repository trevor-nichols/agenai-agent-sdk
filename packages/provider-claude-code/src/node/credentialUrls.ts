// ------------------------------------------------------------------------------------------------
//                credentialUrls.ts - The secrets in a URL Claude Code uses, in every form it makes of them (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude Code parses a remote MCP server's or an HTTP hook's URL with the WHATWG parser and requests its
// serialization, sending the userinfo as an `Authorization: Basic` token its runtime decodes byte for
// byte. It builds more texts from the URL and may print them (tests/support/releases/2.1.328/url-texts.json
// is the inventory): the request target, the origin, the URL without its userinfo, its own redaction (no
// userinfo, query or fragment), the resource (no fragment), and the protected-resource metadata URL (its
// path under the well-known prefix, its query kept). The password, and each query parameter the map-entry rule marks
// (credentialVariables.ts), are secrets, protected as written, as the parser writes them, decoded (both
// readings of `+`), and in the Basic token. A value a reference put into the URL is found in each text
// by building that text from same-shape twins (credentialUrlTwins.ts), which only identify the units of
// the text the value supplies; those are protected whole (credentialUrlUnits.ts). Where no twin keeps
// the structure, everything the value can reach is protected, and the URL is untraced.

import { isIPv4 } from 'node:net';

import {
  claudeCodeUrlFieldsTouched, claudeCodeUrlLayout, claudeCodeUrlTwins, type ClaudeCodeUrlField, type ClaudeCodeUrlLayout,
} from './credentialUrlTwins.js';
import { claudeCodeSuppliedSpan, claudeCodeUrlOverlap } from './credentialUrlUnits.js';
import { CLAUDE_CODE_AMBIENT_VARIABLES, CLAUDE_CODE_CREDENTIAL_SOURCES, CLAUDE_CODE_URL_VARIABLES, type CredentialUrlSource } from './credentialSources.js';
import { claudeCodeUrlCredential, claudeCodeSignInSecrets, claudeCodeOpaqueSecrets, claudeCodeHeaderVariableSecrets, claudeCodeLearnedText, claudeCodeLearnedForms, type ClaudeCodeLearnedValue } from './credentialVariables.js';
import { credentialFieldSpelling, jsonCredentialSpellings } from './credentialSpellings.js';
import { proxyUrlPrefix, querySubstitutions, urlCredentialValue, valueOf, writtenPairs, writtenPassword, type UrlCredentialContext } from './credentialUrlInput.js';

const CREDENTIAL_LENGTH = 8;
const RESOURCE_METADATA = '/.well-known/oauth-protected-resource';

function parse(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Percent-escapes as the bytes they name, everything else as UTF-8: how Claude's runtime decodes a URL's userinfo. */
function percentBytes(text: string): Buffer {
  const bytes: number[] = [];
  for (let index = 0; index < text.length;) {
    if (text[index] === '%' && /^[\da-f]{2}$/iu.test(text.slice(index + 1, index + 3))) {
      bytes.push(parseInt(text.slice(index + 1, index + 3), 16));
      index += 3;
    } else {
      const character = String.fromCodePoint(text.codePointAt(index)!);
      bytes.push(...Buffer.from(character));
      index += character.length;
    }
  }
  return Buffer.from(bytes);
}

/** The `Authorization: Basic` token Claude Code sends for a URL with userinfo, a username alone included. */
const basic = (url: URL) => Buffer.concat([percentBytes(url.username), Buffer.from(':'), percentBytes(url.password)]).toString('base64');

type Role = 'href' | 'target' | 'origin' | 'anonymous' | 'redacted' | 'resource' | 'metadata' | 'metadataTarget' | 'basic';

/** Each text Claude Code builds from `url` (url-texts.json), by role. */
export function claudeCodeUrlTexts(url: URL): ReadonlyMap<Role, string> {
  const texts = new Map<Role, string>([['href', url.href], ['target', `${url.pathname}${url.search}`]]);
  if (url.origin !== 'null') texts.set('origin', url.origin);
  const anonymous = new URL(url.href);
  [anonymous.username, anonymous.password] = ['', ''];
  texts.set('anonymous', anonymous.href);
  const redacted = new URL(url.href);
  [redacted.username, redacted.password, redacted.search, redacted.hash] = ['', '', '', ''];
  texts.set('redacted', redacted.toString().replace(/\/$/u, ''));
  const resource = new URL(url.href);
  resource.hash = '';
  texts.set('resource', resource.href);
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    const metadata = new URL(`${RESOURCE_METADATA}${url.pathname.replace(/\/$/u, '')}`, url);
    metadata.search = url.search;
    texts.set('metadata', metadata.href);
    texts.set('metadataTarget', `${metadata.pathname}${metadata.search}`);
  }
  if (url.username || url.password) texts.set('basic', basic(url));
  return texts;
}

/** Whether the parser read `twin` with `url`'s structure, so their texts line up field for field. */
function sameStructure(url: URL, twin: URL): boolean {
  const labels = (value: URL) => value.hostname.split('.').map((label) => label.startsWith('xn--')).join();
  return url.protocol === twin.protocol && !url.username === !twin.username && !url.password === !twin.password
    && !url.port === !twin.port && !url.search === !twin.search && !url.hash === !twin.hash
    && isIPv4(url.hostname) === isIPv4(twin.hostname) && url.hostname.startsWith('[') === twin.hostname.startsWith('[')
    && labels(url) === labels(twin) && url.pathname.split('/').length === twin.pathname.split('/').length;
}

const ALL: readonly ClaudeCodeUrlField[] = ['scheme', 'userinfo', 'host', 'port', 'path', 'query', 'fragment'];
/** The fields of the URL each text is built from, and whether the text is a URL with a host. */
const ROLES: Readonly<Record<Role, Readonly<{ fields: ReadonlySet<ClaudeCodeUrlField>; isUrl: boolean }>>> = {
  href: { fields: new Set(ALL), isUrl: true },
  target: { fields: new Set(['path', 'query']), isUrl: false },
  origin: { fields: new Set(['scheme', 'host', 'port']), isUrl: true },
  anonymous: { fields: new Set(ALL.filter((field) => field !== 'userinfo')), isUrl: true },
  redacted: { fields: new Set(['scheme', 'host', 'port', 'path']), isUrl: true },
  resource: { fields: new Set(ALL.filter((field) => field !== 'fragment')), isUrl: true },
  metadata: { fields: new Set(['scheme', 'host', 'port', 'path', 'query']), isUrl: true },
  metadataTarget: { fields: new Set(['path', 'query']), isUrl: false },
  basic: { fields: new Set(['userinfo']), isUrl: false },
};

/** Everything of a text that a value touching `touched` fields can reach, from the first such field to the last. */
function reachable(role: Role, text: string, url: URL, touched: ReadonlySet<string>): string {
  if (role === 'basic') return touched.has('userinfo') ? text : '';
  const reached = (name: string, part: string) => (touched.has(name) && part ? [text.indexOf(part)].filter((at) => at >= 0).map((at) => [at, at + part.length]) : []);
  const spans = [...reached('scheme', url.protocol), ...reached('userinfo', url.username), ...reached('userinfo', url.password), ...reached('host', url.hostname),
    ...reached('port', url.port), ...reached('path', url.pathname), ...reached('query', url.search), ...reached('fragment', url.hash)];
  if (spans.length === 0) return '';
  return text.slice(Math.min(...spans.map(([from]) => from!)), Math.max(...spans.map(([, to]) => to!)));
}

/** A host the parser writes character for character, case aside. */
const PLAIN_HOST = /^[A-Za-z0-9.-]*$/u;
/** A character the parser keeps as letters and digits: never a separator, never nothing (an escape, a full stop's variant, a format
 * character, a variation selector or a compatibility form holding a dot all fail this). */
const steady = (character: string) => /^[A-Za-z0-9-]$/u.test(character)
  || (/^[\p{L}\p{Nd}]$/u.test(character) && /^[\p{L}\p{Nd}]+$/u.test(character.normalize('NFKC')));

/**
 * For a value reaching a host the parser rewrites beyond case (an escape, a non-ASCII character, one IDNA maps to a separator or to
 * nothing), which its characters cannot be aligned with: the host's labels the value reaches, whole, or the whole host where the
 * labels cannot be aligned either; undefined for a plain host, an address (one unit of its own) or a value that reaches no host.
 */
function rewrittenHost(layout: ClaudeCodeUrlLayout, url: URL, offset: number, end: number): string | undefined {
  const host = layout.characters(layout.fields.host);
  const written = host.map(({ char }) => char).join('');
  if (!host.some(({ index }) => index >= offset && index < end) || PLAIN_HOST.test(written) || isIPv4(url.hostname) || url.hostname.startsWith('[')) return undefined;
  const labels = url.hostname.split('.');
  if (!host.every(({ char }) => char === '.' || steady(char))) return url.hostname;
  const reached: number[] = [];
  let label = 0;
  for (const { index, char } of host) {
    if (char === '.') label++;
    else if (index >= offset && index < end) reached.push(label);
  }
  if (label + 1 !== labels.length) return url.hostname;
  return labels.slice(Math.min(...reached), Math.max(...reached) + 1).join('.');
}

/**
 * The forms of `value` (at `offset` in `text`) in each text Claude builds from the URL: the units it supplies, whole
 * (credentialUrlUnits.ts), found with the first twin that keeps the URL's structure; where none does, everything the value can reach,
 * and the URL is untraced. The Basic token is one unit, supplied whenever the value reaches the userinfo.
 */
function valueForms(text: string, url: URL, offset: number, value: string): { forms: string[]; untraced: boolean } {
  const end = offset + value.length;
  const texts = claudeCodeUrlTexts(url);
  if (/^[\0-\x20]*$/u.test(text.slice(0, offset)) && /^[\0-\x20]*$/u.test(text.slice(end))) return { forms: [...texts.values()], untraced: false };
  const layout = claudeCodeUrlLayout(text);
  const touched = claudeCodeUrlFieldsTouched(layout, offset, end);
  const rewritten = rewrittenHost(layout, url, offset, end);
  if (rewritten !== undefined) {
    // Untraced: the labels the value reaches, or what it reaches beyond the host, are protected whole.
    const hostOnly = touched.size === 1;
    return { untraced: true, forms: [...texts].map(([role, mine]) => (role === 'basic' ? (touched.has('userinfo') ? mine : '')
      : hostOnly && mine.includes(url.hostname) ? rewritten : reachable(role, mine, url, touched))) };
  }
  const overlap = claudeCodeUrlOverlap(text, layout, url, offset, end);
  const twins = overlap ? claudeCodeUrlTwins(text, offset, value, url, layout)
    .flatMap((raw) => [parse(raw)].filter((twin): twin is URL => twin !== undefined && sameStructure(url, twin)).map((twin) => ({ raw, texts: claudeCodeUrlTexts(twin) }))) : [];
  const forms: string[] = [];
  let untraced = false;
  for (const [role, mine] of texts) {
    if (role === 'basic') {
      if (touched.has('userinfo')) forms.push(mine);
      continue;
    }
    const twin = twins.find((candidate) => candidate.texts.has(role));
    if (!overlap || !twin) {
      untraced = true;
      forms.push(reachable(role, mine, url, touched));
      continue;
    }
    const { fields, isUrl } = ROLES[role];
    forms.push(claudeCodeSuppliedSpan(mine, twin.texts.get(role)!, isUrl, text, twin.raw, overlap, fields));
  }
  return { forms, untraced };
}

/**
 * The secrets in a URL Claude Code uses (`text`): its password and each query parameter the literal map-entry rule marks by its name
 * (a credential term at credential length; reference syntax left as written is none), as written, as the parser writes them and
 * decoded, the userinfo also as its Basic token; and each of `secrets` that occurs in it, decoded and in each form the texts Claude
 * builds keep of it (`onUntraced` hears of a text no twin can line up). Every form needs credential length.
 */
export function claudeCodeUrlSecrets(text: string, secrets: readonly ClaudeCodeLearnedValue[], onUntraced: () => void = () => undefined, source: CredentialUrlSource = 'mcp.url', context: UrlCredentialContext = {})
  : ClaudeCodeLearnedValue[] {
  const prefix = proxyUrlPrefix(text, context.variable ?? source);
  const address = prefix + text;
  const url = parse(address);
  if (!url) return [];
  const found: ClaudeCodeLearnedValue[] = [];
  const rule = CLAUDE_CODE_CREDENTIAL_SOURCES[source];
  const writtenForms = rule.spellings.includes('json') ? context.written : undefined;
  const json = jsonCredentialSpellings(text, writtenForms);
  const raw = rule.origin === 'raw';
  const plain = decoded(url.password);
  const field = writtenPassword(address, url);
  const original = field && { text: field.text, start: field.start - prefix.length };
  const password = url.password ? claudeCodeUrlCredential(source, 'password', 'password',
    urlCredentialValue(plain, url.password, original, 'percent', json, raw, context), [], basic(url), context.variable) : [];
  found.push(...password);
  const written = writtenPairs(text);
  url.search.slice(1).split('&').forEach((pair, index) => {
    const [entry] = new URLSearchParams(pair);
    if (!entry) return;
    const [name, value] = entry;
    const sourcePair = written[index];
    const [own] = sourcePair === undefined ? [] : new URLSearchParams(sourcePair.text);
    const parameter = valueOf({ text: pair, start: 0 }).text;
    const field = own?.[0] === name && own[1] === value && sourcePair !== undefined ? valueOf(sourcePair) : undefined;
    const input = urlCredentialValue(value, parameter, field, 'query', json, raw, context);
    const substitutions = field ? querySubstitutions(field, input, context.substituted ?? []) : [];
    found.push(...claudeCodeUrlCredential(substitutions.length ? 'mcp.query' : source, 'query', name, input, substitutions));
  });
  for (const entry of secrets) {
    const value = claudeCodeLearnedText(entry);
    if (value.trim() === '' || !text.includes(value)) continue;
    const forms = [decoded(value)];
    for (let offset = text.indexOf(value); offset >= 0; offset = text.indexOf(value, offset + 1)) {
      const traced = valueForms(address, url, offset + prefix.length, value);
      forms.push(...traced.forms);
      if (traced.untraced) onUntraced();
    }
    found.push(...claudeCodeLearnedForms([entry], () => forms)
      .filter((form) => claudeCodeLearnedText(form).trim().length >= CREDENTIAL_LENGTH));
  }
  return [...new Set(found)];
}

/** The documented credentials and structured maps in the launch and host environments. */
export function claudeCodeEnvironmentSecrets(env: Readonly<Record<string, string>>): readonly ClaudeCodeLearnedValue[] {
  return [
    ...claudeCodeSignInSecrets(env),
    ...CLAUDE_CODE_AMBIENT_VARIABLES.flatMap((name) => claudeCodeOpaqueSecrets(name, env[name], credentialFieldSpelling(env, name))),
    ...claudeCodeHeaderVariableSecrets(env),
    ...CLAUDE_CODE_URL_VARIABLES.flatMap((name) => (env[name] ? claudeCodeUrlSecrets(env[name], [], undefined, name, { written: credentialFieldSpelling(env, name) }) : [])),
  ];
}
