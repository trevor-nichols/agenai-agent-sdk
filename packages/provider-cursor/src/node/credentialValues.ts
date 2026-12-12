// ------------------------------------------------------------------------------------------------
//                credentialValues.ts - The value rules every credential learning path applies
// ------------------------------------------------------------------------------------------------

import { parseTree } from 'jsonc-parser';

// Every path that learns credential values. MCP configuration (inline, project, user, plugin and
// marketplace servers) judges names and schemes itself and takes its reference rules from here;
// the other paths learn through `cursorLearnedForms`. Declared values are protected whole.
export const cursorCredentialSources = ['mcp-configuration', 'mcp-auth-store', 'mcp-inline-auth-store', 'sdk-auth-store',
  'key-environment', 'api-key-option', 'login-key', 'inference-proxy'] as const;
export type CursorCredentialSource = typeof cursorCredentialSources[number];

export type CursorSchemeToken = { readonly at: number; readonly count: number };
export type CursorExactCredentialForm = { readonly value: string; readonly token?: CursorSchemeToken; readonly wholeOnly?: never;
  readonly authoredJson?: true };
type CursorWholeCredentialForm = { readonly value: string; readonly wholeOnly: true; readonly token?: never; readonly authoredJson?: never };
export type CursorCredentialForm = CursorExactCredentialForm | CursorWholeCredentialForm;
type CursorJsonSpan = {
  readonly type: string;
  readonly offset: number;
  readonly length: number;
  readonly value?: unknown;
  readonly children?: readonly CursorJsonSpan[];
};
export type CursorJsonLocation = { readonly document: string; readonly node: CursorJsonSpan };
export type CursorCredentialTrim = 'http' | 'javascript' | 'none';

// The IANA HTTP Authentication Scheme Registry plus two widely deployed schemes.
// Ignore ASCII case without Unicode folds such as long s and Kelvin sign.
const genuineSchemes = /^(?:Basic|Bearer|Concealed|Digest|DPoP|GNAP|HOBA|Mutual|Negotiate|OAuth|PrivateToken|SCRAM-SHA-1|SCRAM-SHA-256|vapid|AWS4-HMAC-SHA256|Signature)(?![\s\S])/i;
export const isCursorGenuineScheme = (word: string) => genuineSchemes.test(word);
const singleTokenSchemes = new Set(['Basic', 'Bearer', 'DPoP', 'Token', 'ApiKey', 'Api-Key', 'Api-Token']);
export const isCursorSingleTokenScheme = (word: string) => singleTokenSchemes.has(word);

export function cursorTrimmedCredential(value: string, trim: CursorCredentialTrim) {
  const padding = trim === 'http' ? /[ \t\r\n]/u : trim === 'javascript' ? /\s/u : undefined;
  let start = 0;
  let end = value.length;
  if (padding) {
    while (start < end && padding.test(value[start]!)) start++;
    while (end > start && padding.test(value[end - 1]!)) end--;
  }
  return { text: value.slice(start, end), start };
}

// Authorization and the exact single-token spellings use the HTTP separator.
export function cursorTokenAfter(value: string, wordLength: number, separator: 'http' | 'whitespace') {
  const match = (separator === 'http' ? /^[\t ]+(\S+)(?![\s\S])/u : /^\s+(\S+)(?![\s\S])/u).exec(value.slice(wordLength));
  return match?.[1];
}

function schemeToken({ text, start }: ReturnType<typeof cursorTrimmedCredential>, kind: 'genuine' | 'single'): CursorSchemeToken | undefined {
  const word = /^\S+(?=\s)/u.exec(text)?.[0];
  if (!word || !(kind === 'genuine' ? isCursorGenuineScheme(word) : isCursorSingleTokenScheme(word))) return undefined;
  const token = cursorTokenAfter(text, word.length, kind === 'genuine' ? 'whitespace' : 'http');
  if (kind === 'single' && (!token || token.length < 16)) return undefined;
  return token ? { at: start + text.length - token.length, count: token.length } : undefined;
}

export const cursorGenuineToken = (value: ReturnType<typeof cursorTrimmedCredential>) => schemeToken(value, 'genuine');
export const cursorSingleToken = (value: ReturnType<typeof cursorTrimmedCredential>) => schemeToken(value, 'single');

function trimmedReading(value: string) {
  const start = /^[\s\p{White_Space}\p{Cf}]+/u.exec(value)?.[0].length ?? 0;
  if (start === value.length) return '';
  const tail = /[^\s\p{White_Space}\p{Cf}]([\s\p{White_Space}\p{Cf}]+)(?![\s\S])/u.exec(value)?.[1];
  return value.slice(start, value.length - (tail?.length ?? 0));
}

export function isCursorCredentialValue(value: string, floor = 1) {
  if (value.length < floor) return false;
  const text = trimmedReading(value);
  return text !== '' && !isCursorGenuineScheme(text);
}

// Readings inherit admission from the exact value. D56 partial runs belong to that value.
export function cursorCredentialReadings(value: string): CursorWholeCredentialForm[] {
  const withoutFinalLine = value.replace(/(?:\r\n|[\r\n])(?![\s\S])/u, '');
  return [...new Set([trimmedReading(value), withoutFinalLine])]
    .filter((reading) => reading !== value && isCursorCredentialValue(reading))
    .map((reading) => ({ value: reading, wholeOnly: true }));
}

export function cursorCredentialSpelling({ value, token }: CursorExactCredentialForm,
  slice: (from: number, to: number) => string): CursorExactCredentialForm {
  return {
    value: slice(0, value.length),
    token: token && { at: slice(0, token.at).length, count: slice(token.at, token.at + token.count).length },
  };
}

export const cursorJsonCredentialSpelling = (value: string) => JSON.stringify(value).slice(1, -1);

// The text the SDK sends for a value it converts without a type check: template literals,
// Headers, URLSearchParams, new URL and a spawn's environment all use JavaScript's string
// conversion. A value that conversion throws on (a symbol) is never sent.
export function cursorConvertedText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  try { return `${value as string}`; } catch { return undefined; }
}

export function cursorAuthoredJsonSpelling(form: CursorExactCredentialForm, slice: (from: number, to: number) => string): CursorExactCredentialForm {
  return { ...cursorCredentialSpelling(form, slice), authoredJson: true };
}

// A wire spelling can be matched whole alongside the original credential. JSON output can show
// that exact spelling too. Neither spelling contributes additional readings.
function cursorWholeCredentialSpellings(value: string): CursorWholeCredentialForm[] {
  return [...new Set([value, cursorJsonCredentialSpelling(value)])].map((text) => ({ value: text, wholeOnly: true }));
}

// SDK HTTP clients pass the complete value to Headers. In a Bearer header any leading token
// spaces are interior to the header and survive normalization.
export function cursorHeaderCredentialForms(name: string, value: string, prefix = ''): CursorWholeCredentialForm[] {
  const header = prefix + value;
  if (cursorTrimmedCredential(header, 'http').text === header) return [];
  let wire: string | undefined;
  try { wire = new Headers([[name, header]]).get(name)?.slice(prefix.length); } catch { return []; }
  return wire && isCursorCredentialValue(wire) ? cursorWholeCredentialSpellings(wire) : [];
}

// Cursor hands the transport a header map with every x-cursor-auth alias removed. Its
// same-origin fetch wrapper re-adds only the first such value after constructing Headers.
export function cursorMcpHeaderCredentialForms(headers: Readonly<Record<string, string>>, admitted: ReadonlySet<string>) {
  const special = 'x-cursor-auth';
  const entries = Object.entries(headers);
  const transport = entries.filter(([name]) => name.toLowerCase() !== special);
  const selected = entries.find(([name]) => name.toLowerCase() === special);
  let request: Headers;
  try {
    request = new Headers(Object.fromEntries(transport));
    if (selected?.[1]) request.set(special, selected[1]);
  } catch { return []; }

  // Headers normalizes each contribution before joining repeated names with a comma.
  const offsets = new Map<string, number>();
  return (selected ? [...transport, selected] : transport).flatMap(([name, value]) => {
    const key = name.toLowerCase();
    const at = offsets.get(key) ?? 0;
    const end = at + cursorTrimmedCredential(value, 'http').text.length;
    offsets.set(key, end + 2);
    const wire = request.get(key)?.slice(at, end);
    return admitted.has(name) && wire && wire !== value && isCursorCredentialValue(wire) ? cursorWholeCredentialSpellings(wire) : [];
  });
}

export function cursorFormBodySpelling(form: CursorExactCredentialForm): CursorExactCredentialForm {
  return cursorCredentialSpelling(form, (from, to) =>
    new URLSearchParams([['', form.value.slice(from, to)]]).toString().slice(1));
}

// The MCP OAuth client uses either URLSearchParams or a Latin-1 Basic pair, depending on
// the server's advertised methods. For a scheme-bearing secret, map only its token bits.
export function cursorOAuthClientWireForms(id: string, secret: CursorExactCredentialForm): CursorExactCredentialForm[] {
  const forms = [cursorFormBodySpelling(secret)];
  const { value, token } = secret;
  let encoded: string;
  try { encoded = btoa(`${id}:${value}`); } catch { return forms; }
  if (!token) return [...forms, { value: encoded }];
  const offset = id.length + 1 + token.at;
  const at = Math.floor(offset * 8 / 6);
  return [...forms, { value: encoded, token: { at, count: Math.ceil((offset + token.count) * 8 / 6) - at } }];
}

export function cursorJsonLocation(document: string, unreadable?: () => void): CursorJsonLocation | undefined {
  if (!document.includes('\\')) return undefined;
  try {
    const node = parseTree(document);
    return node && { document, node };
  } catch {
    unreadable?.();
    return undefined;
  }
}

export function cursorJsonChild(location: CursorJsonLocation | undefined, key: string | number): CursorJsonLocation | undefined {
  if (!location) return undefined;
  const children = location.node.children;
  const node = typeof key === 'number' ? children?.[key]
    : children?.findLast((property) => property.children?.[0]?.value === key)?.children?.[1];
  return node && { document: location.document, node };
}

// JSON escape sequences each decode to one UTF-16 unit, including paired Unicode escapes.
export function cursorJsonStringSpelling(location: CursorJsonLocation | undefined, decoded: string) {
  if (location?.node.type !== 'string' || location.node.value !== decoded) return undefined;
  const { offset, length } = location.node;
  const text = location.document.slice(offset + 1, offset + length - 1);
  if (text === decoded) return undefined;
  const offsets = [0];
  for (let at = 0; at < text.length;) {
    at += text[at] === '\\' ? text[at + 1] === 'u' ? 6 : 2 : 1;
    offsets.push(at);
  }
  return {
    text,
    offset: (at: number) => offsets[at]!,
    slice: (start: number, end: number) => text.slice(offsets[start], offsets[end]),
  };
}

// Reference syntax Cursor passes through when it does not expand it: a braced reference left in a
// value (an unset ${NAME}, ${NAME:-}, ${NAME-}, ${NAME:=}, ${NAME:?}, ${env.NAME}, and braced
// references in inline servers). A bare $NAME has no expansion in the SDK or its MCP transports.
// A default may itself be a reference (`${A:-${B}}`).
const passedReference = /\$\{((?:[^{}]|\$\{[^{}]*\})*)\}/gu;
const referenceDefault = /^(?:env[:.])?[A-Za-z_][A-Za-z0-9_]*:?[-=?+](.+)$/su;
export type CursorReference = { at: number; end: number; fallback?: { at: number; end: number } };

export function cursorConfiguredReferences(value: string, offset = 0): CursorReference[] {
  const references: CursorReference[] = [];
  for (const match of value.matchAll(passedReference)) {
    const [reference, body] = match;
    const at = offset + match.index;
    const fallback = referenceDefault.exec(body!)?.[1];
    const end = at + reference.length;
    if (fallback === undefined) {
      references.push({ at, end });
      continue;
    }
    const from = end - 1 - fallback.length;
    references.push({ at, end, fallback: { at: from, end: end - 1 } }, ...cursorConfiguredReferences(fallback, from));
  }
  return references;
}

// Only complete reference spans inside this view count. An enclosing reference takes precedence
// over its nested spans, which may survive when Cursor expands the outer default.
export function cursorPassedThrough(value: string, references: readonly CursorReference[], offset = 0) {
  const passed: CursorReference[] = [];
  let rest = '';
  let cursor = 0;
  for (const reference of references) {
    const at = reference.at - offset;
    const end = reference.end - offset;
    if (at < cursor || end > value.length) continue;
    rest += value.slice(cursor, at);
    cursor = end;
    passed.push(reference);
  }
  rest += value.slice(cursor);
  return { passed, rest, only: passed.length > 0 && rest.trim() === '' };
}

// The forms a raw value a source learns is protected in. These sources hold values Cursor sends as
// written (stored tokens, keys, login keys), so reference syntax is never judged in them; only
// configured text Cursor expands or sends as text is, through `cursorPassedThrough`.
export function cursorLearnedForms(source: Exclude<CursorCredentialSource, 'mcp-configuration'>, raw: unknown,
  location?: CursorJsonLocation): CursorCredentialForm[] {
  if (typeof raw !== 'string') return [];
  const inference = source === 'inference-proxy';
  const value = inference ? raw.trim() : raw;
  const mcpStore = source === 'mcp-auth-store' || source === 'mcp-inline-auth-store';
  if (!isCursorCredentialValue(value, mcpStore ? 8 : 1)) return [];
  const token = cursorGenuineToken(cursorTrimmedCredential(value, inference ? 'none' : 'http'));
  const exact = { value, token };
  const forms: CursorCredentialForm[] = [exact, ...cursorCredentialReadings(value)];
  const spelling = cursorJsonStringSpelling(location, value);
  if (spelling) forms.push(cursorAuthoredJsonSpelling(exact, spelling.slice));
  if (inference && raw !== value) forms.push(...cursorWholeCredentialSpellings(raw));
  if (source === 'key-environment' || source === 'api-key-option' || source === 'login-key') {
    forms.push(...cursorHeaderCredentialForms('Authorization', value, 'Bearer '));
  }
  return forms;
}
