import { claudeCodeUrlLayout } from './credentialUrlTwins.js';
import { composeCredentialSpelling, credentialSpelling, sliceCredentialSpelling, type CredentialSpelling } from './credentialSpellings.js';
import type { CredentialUrlVariable } from './credentialSources.js';
import type { CredentialText } from './credentialProvenance.js';
import type { ClaudeCodeExpansion } from './expansion.js';

const decoded = (text: string) => {
  try { return decodeURIComponent(text); } catch { return text; }
};

// Claude's HTTPS request proxy and its parent proxy loader supply a scheme for bare addresses.
const PROXY_PROTOCOLS = new Map([
  ['HTTP_PROXY', 'http'], ['http_proxy', 'http'],
  ['HTTPS_PROXY', 'https'], ['https_proxy', 'https'],
  ['ALL_PROXY', 'https'], ['all_proxy', 'https'],
]);

export function proxyUrlPrefix(text: string, source: string): string {
  const protocol = PROXY_PROTOCOLS.get(source);
  return protocol && !claudeCodeUrlLayout(text).scheme ? `${protocol}://` : '';
}

type UrlSlice = { readonly text: string; readonly start: number };

/** The password as written in the URL, where a reparse reads exactly those bytes. */
export function writtenPassword(text: string, url: URL): UrlSlice | undefined {
  const range = claudeCodeUrlLayout(text).fields.userinfo;
  if (!range) return undefined;
  const colon = text.slice(range.from, range.to).indexOf(':');
  if (colon < 0) return undefined;
  const start = range.from + colon + 1;
  const written = text.slice(start, range.to);
  const scratch = new URL('http://scratch.invalid/');
  scratch.password = written;
  return scratch.password === url.password ? { text: written, start } : undefined;
}

/** Each query value's location in the original URL, beside the key URLSearchParams will read. */
export function writtenPairs(text: string): UrlSlice[] {
  const [start, fragment] = [text.indexOf('?'), text.indexOf('#')];
  if (start < 0 || (fragment >= 0 && fragment < start)) return [];
  let at = start + 1;
  return text.slice(at, fragment > start ? fragment : undefined).split('&').map((pair) => {
    const field = { text: pair, start: at };
    at += pair.length + 1;
    return field;
  });
}

export function valueOf(pair: UrlSlice): UrlSlice {
  const equals = pair.text.indexOf('=');
  return equals < 0 ? { text: '', start: pair.start + pair.text.length }
    : { text: pair.text.slice(equals + 1), start: pair.start + equals + 1 };
}

function configuredSyntax(value: string, written: UrlSlice | undefined, spelling: CredentialSpelling | undefined,
  encoding: 'percent' | 'query', context: UrlCredentialContext): string {
  if (!written) return value;
  const { start } = written;
  const syntax = context.syntax?.slice(start, start + written.text.length) ?? written.text;
  const decodedSyntax = encoding === 'query' ? new URLSearchParams(`v=${syntax}`).get('v')! : decoded(syntax);
  if (decodedSyntax.length !== value.length) return value;
  return decodedSyntax.replaceAll('$', (dollar, at: number) => {
    const byte = start + (spelling?.offsets[at] ?? at);
    return context.origins?.some((span) => span.raw && span.start <= byte && byte < span.end) ? '.' : dollar;
  });
}

export function querySubstitutions(field: UrlSlice, input: CredentialText, substitutions: ClaudeCodeExpansion['substituted']) {
  const offsets = input.encoded?.spelling?.offsets;
  return substitutions.flatMap((entry) => {
    if (entry.at === undefined || entry.at < field.start || entry.at + entry.value.length > field.start + field.text.length) return [];
    const start = entry.at - field.start;
    const end = start + entry.value.length;
    const from = offsets?.indexOf(start) ?? start;
    const to = offsets?.lastIndexOf(end) ?? end;
    return from < 0 || to < 0 ? [] : [{ ...entry, at: from, value: input.text.slice(from, to) }];
  });
}

export interface UrlCredentialContext extends Partial<Pick<ClaudeCodeExpansion, 'syntax' | 'origins' | 'substituted'>> {
  readonly written?: CredentialSpelling;
  readonly variable?: CredentialUrlVariable;
}

/** Convert a URL field to decoded text with positions in each spelling the parser can expose. */
export function urlCredentialValue(value: string, serialized: string, written: UrlSlice | undefined, encoding: 'percent' | 'query',
  json: readonly CredentialSpelling[], raw: boolean, context: UrlCredentialContext): CredentialText {
  const normalized = credentialSpelling(value, serialized, encoding);
  const original = written && credentialSpelling(value, written.text, encoding);
  const readable = written && (original || written.text === value) ? written : undefined;
  const nested = readable ? json.map((form) => sliceCredentialSpelling(form, readable.start, readable.start + readable.text.length)) : [];
  const spellings = [...(normalized ? [normalized] : []), ...(original ? [original] : []),
    ...nested.map((form) => original ? composeCredentialSpelling(original, form) : form)];
  // Some diagnostics percent-decode a query value without form-decoding its plus signs.
  // The plus and corresponding ASCII space occupy the same decoded unit.
  if (encoding === 'query' && normalized) {
    const alternate = new URLSearchParams(`v=${serialized.replaceAll('+', '%2B')}`).get('v')!;
    if (alternate !== value && alternate.length === value.length) {
      spellings.push({ text: alternate, offsets: Array.from({ length: value.length + 1 }, (_, index) => index) });
    }
  }
  const syntax = raw ? undefined : configuredSyntax(value, readable, original, encoding, context);
  return { text: value, syntax, spellings, origins: readable ? context.origins : undefined,
    encoded: readable ? { start: readable.start, spelling: original } : undefined };
}
