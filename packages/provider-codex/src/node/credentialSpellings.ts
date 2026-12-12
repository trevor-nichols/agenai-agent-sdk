// Credential spelling and the decoded positions each written unit represents.
import { codexDecodeComponent } from './credentialPercent.js';
import { CODEX_CREDENTIAL_SOURCES, type CodexCredentialEncoding, type CodexCredentialSourceKey, type CodexSourcesStartingWith, type CodexSourcesWith } from './credentialSources.js';
import { pythonQuotePlus } from './pythonRepr.js';
import { pythonUniversalNewlines } from './pythonStrings.js';
import type { CodexMeasuredSpan, CodexTokenRange } from './streamCredentials.js';

const SOURCE_TEXT = Symbol('Codex credential source text');
type Offset = CodexTokenRange | undefined;

interface WrittenForm {
  readonly encodings: readonly CodexCredentialEncoding[];
  readonly text: string;
  readonly offsets: readonly Offset[];
}

export interface CodexSpellingSource {
  readonly [SOURCE_TEXT]: true;
  readonly key: CodexCredentialSourceKey;
  readonly text: string;
  readonly written: readonly WrittenForm[];
  /** For a component, its decoded positions projected onto the input containing it. */
  readonly inputOffsets?: readonly Offset[];
  /** The consumer uses this component and its interpolated parts as written. */
  readonly literal?: true;
}

/** The spelling JSON uses when it prints a string value. */
export const codexEscapedForm = (value: string): string => JSON.stringify(value).slice(1, -1);

const source = (key: CodexCredentialSourceKey, text: string, written: readonly WrittenForm[]): CodexSpellingSource =>
  ({ [SOURCE_TEXT]: true, key, text, written });

/** A value already in its native text representation, with no second encoding at this read site. */
type NativeSource = Exclude<CodexCredentialSourceKey,
  CodexSourcesWith<'json' | 'toml' | 'dotenv' | 'percent' | 'form'>>;

export const codexNativeText = (key: NativeSource, text: string): CodexSpellingSource => source(key, text, []);

const JSON_UNIT = /\\(?:u[\da-fA-F]{4}|.)|[^\\]/gsu;
const TOML_LITERAL_UNIT = /\r\n|./gsu;
const TOML_UNIT = /\\(?:[ \t]*\r?\n[ \t\r\n]*|u[\da-fA-F]{4}|U[\da-fA-F]{8}|x[\da-fA-F]{2}|.)|\r\n|[^\\]/gsu;

function quotedOffsets(raw: string, syntax: 'json' | 'basic' | 'literal'): readonly Offset[] {
  const offsets: CodexTokenRange[] = [];
  const units = syntax === 'json' ? JSON_UNIT : syntax === 'basic' ? TOML_UNIT : TOML_LITERAL_UNIT;
  for (const match of raw.matchAll(units)) {
    const [unit] = match;
    const start = match.index;
    const end = start + unit.length;
    if (unit[0] !== '\\' && unit.length === 2 && unit !== '\r\n') {
      offsets.push({ start, end: start + 1 }, { start: start + 1, end });
    } else if (syntax === 'basic' && unit[0] === '\\' && unit.includes('\n')) {
      continue;
    } else {
      offsets.push({ start, end });
      if (unit.startsWith('\\U') && Number.parseInt(unit.slice(2), 16) > 0xffff) offsets.push({ start, end });
    }
  }
  if (offsets.length > 0) {
    offsets[0] = { ...offsets[0]!, start: 0 };
    offsets[offsets.length - 1] = { ...offsets.at(-1)!, end: raw.length };
  }
  return offsets;
}

export type CodexQuotedSource = CodexSourcesStartingWith<'json' | 'toml'>;

/** The reader supplies the file spellings and the table selects their syntax. */
export function codexQuotedText(key: CodexQuotedSource, text: string, written: Iterable<string>, tomlSyntax: 'basic' | 'literal' = 'basic'): CodexSpellingSource {
  const encoding = CODEX_CREDENTIAL_SOURCES[key].written[0];
  return source(key, text, [...written].flatMap((raw) => {
    if (raw === text) return [];
    const offsets = quotedOffsets(raw, encoding === 'json' ? 'json' : tomlSyntax);
    return offsets.length === text.length ? [{ encodings: [encoding], text: raw, offsets }] : [];
  }));
}

/** google-auth sends the value in a form body, where `urlencode` spells it with `quote_plus`. */
export function codexPythonFormSpelling(input: CodexSpellingSource): CodexSpellingSource {
  const form = pythonQuotePlus(input.text);
  if (form === undefined || form.text === input.text) return input;
  return { ...input, written: [...input.written, { encodings: ['form'], text: form.text, offsets: form.offsets }] };
}

/** RFC 6749 and the native Rust form encoder use the WHATWG byte set. */
export const codexFormValue = (value: string): string => new URLSearchParams([['', value]]).toString().slice(1);

export function codexWhatwgFormSpelling(input: CodexSpellingSource): CodexSpellingSource {
  const text = codexFormValue(input.text);
  if (text === input.text) return input;
  const { offsets } = codexDecodeComponent(text, 'form');
  return { ...input, written: [...input.written, { encodings: ['form'], text, offsets }] };
}

/** Python opens subject files with universal newlines. Keep the file's authored line endings as a spelling. */
export function codexGoogleSubjectText(raw: string): CodexSpellingSource {
  const text = pythonUniversalNewlines(raw);
  return source('googleSubjectText', text, text === raw ? [] : [{ encodings: [], text: raw, offsets: quotedOffsets(raw, 'literal') }]);
}

/** Dotenvy's parser supplies offsets because interpolation replaces syntax with bytes that have their own origin. */
export function codexDotenvText(key: CodexSourcesWith<'dotenv'>, text: string, written: string, offsets: readonly Offset[]): CodexSpellingSource {
  return source(key, text, [{ encodings: ['dotenv'], text: written, offsets }]);
}

/** Reuse captured dotenv spelling when the same assignment reaches a specific configuration site. */
export function codexCredentialEnvironment(key: CodexSourcesWith<'dotenv'>, text: string, assignment: CodexSpellingSource | undefined): CodexSpellingSource {
  return source(key, text, assignment?.written ?? []);
}

function offsetSpan(offsets: readonly Offset[], start: number, end: number): CodexTokenRange | undefined {
  if (start >= end || end > offsets.length) return undefined;
  for (let at = start; at < end; at += 1) if (offsets[at] === undefined) return undefined;
  return { start: offsets[start]!.start, end: offsets[end - 1]!.end };
}

export function codexInputSpan(source: CodexSpellingSource, start: number, end: number): CodexTokenRange | undefined {
  if (start >= end) return undefined;
  return source.inputOffsets === undefined ? { start, end } : offsetSpan(source.inputOffsets, start, end);
}

interface EncodedComponent extends CodexTokenRange {
  readonly literal?: true;
  readonly decoded?: ReturnType<typeof codexDecodeComponent>;
  readonly normalized?: string;
  readonly compact?: { readonly text: string; readonly positions: readonly number[] };
}

/** A decoded URL/OTLP component with its raw spelling and enclosing file spelling, composed by position. */
export function codexPercentComponent(
  key: CodexSourcesWith<'percent'> | CodexSourcesWith<'form'>, input: CodexSpellingSource, span: EncodedComponent,
): CodexSpellingSource {
  const raw = input.text.slice(span.start, span.end);
  const encoded = span.compact?.text ?? raw;
  const encodings = CODEX_CREDENTIAL_SOURCES[key].written;
  const inner = encodings[0];
  const mode = span.literal ? 'literal' : key === 'otlpList' ? 'otlp' : inner;
  const { text, offsets } = span.decoded ?? codexDecodeComponent(encoded, mode);
  const inputOffsets = offsets.map(({ start, end }) => ({
    start: span.compact?.positions[start] ?? span.start + start,
    end: span.compact === undefined ? span.start + end : span.compact.positions[end - 1]! + 1,
  }));
  // Join an ignored run to the character before it, preserving the exact spelling across component projections.
  for (let index = 0; index < inputOffsets.length - 1; index++) {
    const current = inputOffsets[index]!;
    current.end = Math.max(current.end, inputOffsets[index + 1]!.start);
  }
  if (inputOffsets.length > 0) {
    inputOffsets[0]!.start = span.start;
    inputOffsets[inputOffsets.length - 1]!.end = span.end;
  }
  const written: WrittenForm[] = [{ encodings: [inner], text: raw, offsets: inputOffsets.map(({ start, end }) => ({
    start: start - span.start, end: end - span.start,
  })) }];
  for (const representation of new Set([encoded, span.normalized])) {
    if (representation === undefined || representation === raw) continue;
    const decoded = codexDecodeComponent(representation, mode);
    if (decoded.text === text) written.push({ encodings: [inner], text: representation, offsets: decoded.offsets });
  }
  for (const parent of input.written) {
    if (!parent.encodings.every((encoding, at) => encoding === encodings[at + 1])) continue;
    written.push({ encodings: [inner, ...parent.encodings], text: parent.text,
      offsets: inputOffsets.map(({ start, end }) => offsetSpan(parent.offsets, start, end)) });
  }
  return { ...source(key, text, written), inputOffsets, ...(span.literal ? { literal: true } : {}) };
}

const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const SPECIAL_SCHEME = /^(?:file|ftp|https?|wss?):$/iu;
const SOCKS_SCHEME = /^socks(?:4a?|5h?)?:$/iu;
/** Admit components only from a valid whole URL, then project its delimiters to the original UTF-16 offsets. */
export function codexUrlSpans(value: string, proxy = false): { password?: EncodedComponent; query: EncodedComponent[] } | undefined {
  let left = 0;
  let right = value.length;
  while (left < right && value.charCodeAt(left) <= 0x20) left++;
  while (right > left && value.charCodeAt(right - 1) <= 0x20) right--;
  const positions: number[] = [];
  let text = '';
  for (let index = left; index < right; index++) {
    const unit = value[index];
    if (unit === '\t' || unit === '\r' || unit === '\n') continue;
    positions.push(index);
    text += unit;
  }
  const scheme = URL_SCHEME.exec(text)?.[0];
  // A bare proxy authority can begin with user:password@. Explicit proxy schemes can also omit the slashes.
  const implicitProxy = proxy && (scheme === undefined ||
    (!SPECIAL_SCHEME.test(scheme) && !SOCKS_SCHEME.test(scheme) && !text.startsWith('/', scheme.length)));
  const parsed = URL.parse(implicitProxy ? `http://${value}` : value);
  if (parsed === null) return undefined;
  const protocol = parsed.protocol;
  const special = SPECIAL_SCHEME.test(protocol);
  const authorityStart = implicitProxy ? 0 : protocol.length;
  let at = authorityStart;
  const slash = (unit: string | undefined) => unit === '/' || (special && unit === '\\');
  const component = (after: number, end: number, normalized: string): EncodedComponent => {
    const start = positions[after]! + 1;
    const stop = positions[end] ?? right;
    const encoded = text.slice(after + 1, end);
    return { start, end: stop, normalized, ...(stop - start === encoded.length ? {} : {
      compact: { text: encoded, positions: positions.slice(after + 1, end) },
    }) };
  };
  let password: EncodedComponent | undefined;
  const hasAuthority = implicitProxy || (special && protocol !== 'file:') || (slash(text[at]) && slash(text[at + 1]));
  if (hasAuthority) {
    if (special && protocol !== 'file:') while (slash(text[at])) at++;
    else at += 2;
    let colon = -1;
    let userinfoEnd = -1;
    for (; at < text.length; at++) {
      const unit = text[at];
      if (slash(unit) || unit === '?' || unit === '#') break;
      if (unit === ':' && colon < 0) colon = at;
      if (unit === '@') userinfoEnd = at;
    }
    if (parsed.password && colon >= 0 && colon + 1 < userinfoEnd) password = component(colon, userinfoEnd, parsed.password);
  }

  while (at < text.length && text[at] !== '?' && text[at] !== '#') at++;
  const query: EncodedComponent[] = [];
  if (text[at] === '?') {
    let equals = -1;
    const serialized = parsed.search.slice(1).split('&');
    let pair = 0;
    for (at++; at <= text.length; at++) {
      const unit = text[at];
      if (unit === '&' || unit === '#' || unit === undefined) {
        const field = serialized[pair++];
        if (field !== undefined && equals >= 0 && equals + 1 < at) {
          query.push(component(equals, at, field.slice(field.indexOf('=') + 1)));
        }
        equals = -1;
        if (unit !== '&') break;
      } else if (unit === '=' && equals < 0) {
        equals = at;
      }
    }
  }
  return { ...(password === undefined ? {} : { password }), query };
}

export interface CodexProtectedForm {
  readonly text: string;
  readonly span: CodexMeasuredSpan;
}

/** Project the exact value into its authored and encoded forms. Alternate readings stay in consumer text. */
export function codexSpellingForms(source: CodexSpellingSource, exact: CodexTokenRange,
  token: CodexTokenRange | undefined, readings: readonly CodexTokenRange[]): CodexProtectedForm[] {
  const forms: CodexProtectedForm[] = [];
  const significant = token === undefined ? exact : { start: exact.start + token.start, end: exact.start + token.end };
  const include = (text: string, project: (span: CodexTokenRange) => CodexTokenRange | undefined, includeReadings = false) => {
    const whole = project(exact);
    const measured = project(significant);
    if (whole === undefined || measured === undefined) return;
    forms.push({ text: text.slice(whole.start, whole.end),
      span: { start: measured.start - whole.start, end: measured.end - whole.start } });
    if (!includeReadings || readings.length === 0) return;
    const minimum = Math.ceil((measured.end - measured.start) / 2);
    const byteMinimum = Math.ceil(Buffer.byteLength(text.slice(measured.start, measured.end)) / 2);
    for (const reading of readings) {
      const projected = project({ start: exact.start + reading.start, end: exact.start + reading.end });
      if (projected === undefined) continue;
      const end = Math.max(0, Math.min(measured.end, projected.end) - projected.start);
      const start = Math.min(end, Math.max(0, measured.start - projected.start));
      forms.push({ text: text.slice(projected.start, projected.end), span: { start, end, minimum, byteMinimum } });
    }
  };
  include(source.text, (span) => span, true);
  const decoded = source.text.slice(exact.start, exact.end);
  const escaped = codexEscapedForm(decoded);
  if (escaped !== decoded) {
    const position = (at: number) => codexEscapedForm(decoded.slice(0, at - exact.start)).length;
    include(escaped, ({ start, end }) => ({ start: position(start), end: position(end) }));
  }
  for (const form of source.written) include(form.text, ({ start, end }) => offsetSpan(form.offsets, start, end));
  return forms;
}
