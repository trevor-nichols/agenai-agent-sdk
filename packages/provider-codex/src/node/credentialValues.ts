// ------------------------------------------------------------------------------------------------
//                credentialValues.ts - Item 6's rules for one configured value, which every learning path reads values through - Dependencies: credentialNames, streamCredentials
// ------------------------------------------------------------------------------------------------

import { codexCredentialConsumer } from './credentialConsumers.js';
import {
  codexAuthorizationHeader, codexCredentialName,
  codexGenuineSchemeToken, codexHeaderSchemeToken, codexSchemeWord, codexTrimCredential, codexTrimReading, codexWholeHeader,
} from './credentialNames.js';
import { CODEX_CREDENTIAL_SOURCES } from './credentialSources.js';
import { codexSpellingForms, type CodexSpellingSource } from './credentialSpellings.js';
import { pythonStrip } from './pythonStrings.js';
import { codexAuthorizationToken, type CodexTokenRange } from './streamCredentials.js';

/** A run of literal text, or a reference with the word its operator carries (a default, an alternate, a message). */
type Part = Readonly<{ text: string }> | Readonly<{ word: null }>
  | Readonly<{ word: readonly Part[]; wordText: string; wordStart: number; credentialDefault: boolean }>;

const BRACED_NAME = /^[A-Za-z_][A-Za-z0-9_]*/u;
/** `${env.NAME}`, reference syntax item 6 names beside `${NAME}`: one name, no operator. */
const ENV_DOTTED = /^env\.[A-Za-z_][A-Za-z0-9_]*\}/u;
const IDENTIFIER = /^[A-Za-z0-9_]+/u;
const UPPER_NAME = /^[A-Z_][A-Z0-9_]*$/u;
const OPERATOR = /^(?::[-=?+]|[-=?+])/u;
const DEFAULT_OPERATOR = /^:?[-=]$/u;

/**
 * `text` from `at`, read as Codex's configuration writes references, which Codex passes on unexpanded: `${NAME}` with
 * an optional operator (`-`, `:-`, `=`, `:=`, `?`, `:?`, `+`, `:+`) and its word, which may hold references in turn,
 * `${env.NAME}`, and a brace-less `$NAME` only where `NAME` is an upper-case variable name (`$ecret…` is text). Inside a
 * word the reading stops at its closing brace; an unclosed `${` is text.
 */
function parse(text: string, at: number, inWord: boolean): [Part[], number] {
  const parts: Part[] = [];
  let literal = '';
  const flush = () => {
    if (literal) parts.push({ text: literal });
    literal = '';
  };
  let index = at;
  while (index < text.length) {
    if (inWord && text[index] === '}') break;
    if (text.startsWith('${', index)) {
      const dotted = ENV_DOTTED.exec(text.slice(index + 2));
      if (dotted) {
        flush();
        parts.push({ word: null });
        index += 2 + dotted[0].length;
        continue;
      }
      const name = BRACED_NAME.exec(text.slice(index + 2));
      if (name) {
        let end = index + 2 + name[0].length;
        let word: Part[] | null = null;
        let wordText = '';
        let wordStart = end;
        const operator = OPERATOR.exec(text.slice(end));
        if (operator) {
          wordStart = end + operator[0].length;
          [word, end] = parse(text, wordStart, true);
          wordText = text.slice(wordStart, end);
        }
        if (text[end] === '}') {
          flush();
          const credentialDefault = operator !== null && DEFAULT_OPERATOR.test(operator[0]) && codexCredentialName(name[0]);
          parts.push(word === null ? { word } : { word, wordText, wordStart, credentialDefault });
          index = end + 1;
          continue;
        }
      }
    } else if (text[index] === '$') {
      const identifier = IDENTIFIER.exec(text.slice(index + 1))?.[0];
      if (identifier !== undefined && UPPER_NAME.test(identifier)) {
        flush();
        parts.push({ word: null });
        index += 1 + identifier.length;
        continue;
      }
    }
    literal += text[index];
    index += 1;
  }
  flush();
  return [parts, index];
}

const partsOf = (value: string) => parse(value, 0, false)[0];
/** Text that is only whitespace is no literal: references it separates stay reference syntax. */
const blank = (part: Part) => 'text' in part && codexTrimCredential(part.text).text === '';
const hasLiteral = (parts: readonly Part[]): boolean => parts.some((part) => 'text' in part
  ? !blank(part) : part.word !== null && hasLiteral(part.word));
function literalsIn(parts: readonly Part[], credentialDefaultsOnly = false): { text: string; start: number }[] {
  return parts.flatMap((part) => {
    if (!('word' in part) || part.word === null) return [];
    const literal = (!credentialDefaultsOnly || part.credentialDefault) && part.word.some((inner) => 'text' in inner && !blank(inner));
    return [...literal ? [{ text: part.wordText, start: part.wordStart }] : [], ...literalsIn(part.word, credentialDefaultsOnly)];
  });
}

/** Reference syntax alone: it names variables Codex passes on unexpanded and holds no secret. */
export function codexReferencesOnly(value: string): boolean {
  const parts = partsOf(value);
  return parts.some((part) => 'word' in part) && !hasLiteral(parts);
}

/**
 * In an `Authorization` header a first word counts as a scheme if it is a genuine scheme or shorter than a credential,
 * or, in configured text, a reference (item 6: it makes the value reference syntax where nothing literal follows; the
 * length test never applies to a reference, whose spelling is no value). In a value Codex substitutes from its
 * environment, which it never expands again, reference syntax is literal text.
 */
const schemeLike = (word: string, source: CodexValueSource) =>
  (source === 'configured' && codexReferencesOnly(word)) || codexSchemeWord(word) || word.length < 8;

/** Once a header rule has identified a token, only a qualifying first word makes the whole value a scheme pair. */
function codexSchemePrefixCounts(authorization: boolean, value: string, source: CodexValueSource): boolean {
  if (!authorization) return true;
  const first = /^([^\p{White_Space}]+)/u.exec(value)?.[1];
  return first !== undefined && schemeLike(first, source);
}

/** In `Authorization` or `Proxy-Authorization`, a first word that counts as no scheme: a secret alone, at the floor. */
function codexHeaderLongWord(value: string, source: CodexValueSource): string | undefined {
  const first = /^([^\p{White_Space}]+)[ \t]+[^\p{White_Space}]/u.exec(value)?.[1];
  return first !== undefined && !schemeLike(first, source) ? first : undefined;
}

/** A header list's credentials, and the scheme pairs its header rules read: only those, never inferred from the values. */
export interface CodexHeaderSecrets {
  readonly values: readonly CodexStoredValue[];
  readonly schemes: readonly CodexSchemePair[];
}

/**
 * A header whose own scheme is followed only by references names variables and holds no secret. In `Authorization`
 * and `Proxy-Authorization` that scheme is a genuine one or a first word shorter than 8 characters, so
 * `Authorization: <long literal> ${REF}` and `SharedKey ${X}` are literals, protected whole.
 */
function codexConfiguredReferenceOnly(value: string, authorization = false): boolean {
  if (codexReferencesOnly(value)) return true;
  const [, first, rest] = /^([^\p{White_Space}]+)\p{White_Space}+(.+)$/su.exec(codexTrimCredential(value).text) ?? [];
  if (first === undefined) return false;
  const hasScheme = authorization ? schemeLike(first, 'configured') : codexSchemeWord(first);
  return hasScheme && codexReferencesOnly(rest);
}

/** A named entry classified from the source's header grammar and the decoded value's spans. */
export function codexHeaderSecrets(name: string, source: CodexSpellingSource, variable?: string): CodexHeaderSecrets {
  const { origin, grammar, httpHeader } = CODEX_CREDENTIAL_SOURCES[source.key];
  const authorization = httpHeader && codexAuthorizationHeader(name);
  const { text, start } = codexTrimCredential(source.text);
  const values: CodexStoredValue[] = [];
  const schemes: CodexSchemePair[] = [];
  if (!text || codexSchemeWord(text) || (origin === 'configured' && codexConfiguredReferenceOnly(text, authorization))) return { values, schemes };
  const provenance = origin === 'configured' ? 'configured' : 'actual';
  const token = codexHeaderSchemeToken(name, text, authorization);
  let stored = codexStoredValue(source);
  if (token !== undefined) {
    const range = { start: start + token.range.start, end: start + token.range.end };
    values.push(codexStoredValue(source, range));
    if (!(provenance === 'configured' && codexReferencesOnly(token.text)) && codexSchemePrefixCounts(authorization, text, provenance)) {
      stored = { ...stored, token: range };
      schemes.push([stored, range]);
    }
  }
  if (codexWholeHeader(grammar, name, variable)) values.push(stored);
  else if (provenance === 'configured') {
    for (const literal of literalsIn(partsOf(source.text), true)) {
      values.push(codexStoredDefault(source, literal, 0));
    }
  }
  const word = authorization ? codexHeaderLongWord(text, provenance) : undefined;
  if (word !== undefined) values.push(codexStoredValue(source, { start, end: start + word.length }));
  return { values, schemes };
}

/** A decoded span with a mandatory source key and written-text provenance. */
const STORED = Symbol('Codex stored credential');
export interface CodexStoredValue {
  readonly [STORED]: true;
  readonly text: string;
  readonly source: CodexSpellingSource;
  readonly start: number;
  readonly effectiveDefault?: true;
  /** Token assigned by the header rule for this particular value, in its decoded coordinates. */
  readonly token?: CodexTokenRange;
}

export function codexStoredValue(source: CodexSpellingSource, range: CodexTokenRange = { start: 0, end: source.text.length }): CodexStoredValue {
  return { [STORED]: true, text: source.text.slice(range.start, range.end), source, start: range.start };
}

function codexStoredDefault(source: CodexSpellingSource, literal: { text: string; start: number }, offset: number): CodexStoredValue {
  const start = offset + literal.start;
  return { ...codexStoredValue(source, { start, end: start + literal.text.length }), effectiveDefault: true };
}

/** The whole value and the token its source rule read: where a value or stream ends, a held prefix counts once it covers half that token. */
export type CodexSchemePair = readonly [value: CodexStoredValue, token: CodexTokenRange];

/** A credential inferred from a name has at least this length, so ordinary short flags stay visible. */
export const CODEX_INFERRED_CREDENTIAL_LENGTH = 8;

const LEARNED = Symbol('Codex learned credential');

/** Only classification here can construct a value accepted by the credential set. */
export interface CodexLearnedValue {
  readonly text: string;
  readonly minimum: number;
  readonly spelling: CodexStoredValue;
  readonly token?: CodexTokenRange;
  readonly [LEARNED]: true;
}

/** The reference grammar used at this position. */
export type CodexValueSource = 'configured' | 'actual';

const learned = (value: CodexStoredValue, minimum: number, token?: CodexTokenRange): CodexLearnedValue =>
  ({ [LEARNED]: true, text: value.text, minimum, spelling: value, ...(token === undefined ? {} : { token }) });

/** Classify a non-reference scalar or a default in its own native value and keep its original field coordinates. */
function configuredSchemeValue(value: CodexStoredValue, minimum: number): readonly CodexLearnedValue[] {
  if (codexConfiguredReferenceOnly(value.text)) return [];
  const { text, start } = codexTrimCredential(value.text);
  const match = codexGenuineSchemeToken(text) ?? codexAuthorizationToken(text);
  if (match === undefined || codexReferencesOnly(match.text)) return [learned(value, minimum)];
  const range = { start: start + match.range.start, end: start + match.range.end };
  const token = codexStoredValue(value.source, { start: value.start + range.start, end: value.start + range.end });
  return [learned(value, minimum, range), learned(token, minimum)];
}

/** A value's declared origin determines whether references are literal or configured syntax. */
export function codexReadStored(value: CodexStoredValue, floor = 1): readonly CodexLearnedValue[] {
  const policy = CODEX_CREDENTIAL_SOURCES[value.source.key];
  if (policy.origin === 'public') return [];
  const minimum = Math.max(policy.minimum, floor, value.effectiveDefault ? CODEX_INFERRED_CREDENTIAL_LENGTH : 1);
  const { text, start } = codexTrimCredential(value.text);
  const range = codexGenuineSchemeToken(text)?.range;
  const token = value.token ?? (range === undefined ? undefined : { start: start + range.start, end: start + range.end });
  if (policy.origin !== 'configured') return [learned(value, minimum, token)];
  const inner = literalsIn(partsOf(value.text)).flatMap((literal) => configuredSchemeValue(
    codexStoredDefault(value.source, literal, value.start),
    Math.max(minimum, CODEX_INFERRED_CREDENTIAL_LENGTH),
  ));
  if (value.effectiveDefault || policy.grammar === 'scheme-scalar') return [...inner, ...configuredSchemeValue(value, minimum)];
  return codexConfiguredReferenceOnly(value.text) ? inner : [...inner, learned(value, minimum, token)];
}

/** The scalar credential site and any independently credential-bearing token its grammar exposes. */
export function codexReadScalar(source: CodexSpellingSource, floor = 1): readonly CodexLearnedValue[] {
  const { grammar } = CODEX_CREDENTIAL_SOURCES[source.key];
  const whole = codexReadStored(codexStoredValue(source), floor);
  if (grammar !== 'variable' && grammar !== 'redacted-scalar') return whole;
  if (grammar === 'redacted-scalar' && codexConfiguredReferenceOnly(source.text)) return whole;
  const { text, start } = codexTrimCredential(source.text);
  const token = grammar === 'variable' ? codexAuthorizationToken(text)
    : codexGenuineSchemeToken(text) ?? codexAuthorizationToken(text);
  return token === undefined ? whole : [...whole, ...codexReadStored(codexStoredValue(source, {
    start: start + token.range.start, end: start + token.range.end,
  }), grammar === 'variable' ? 1 : floor)];
}

/** `values` with at least `floor` characters needed: a server Codex may not load keeps the literal rule's floor. */
export const codexFloored = (values: readonly CodexLearnedValue[], floor: number): readonly CodexLearnedValue[] =>
  values.map((value) => learned(value.spelling, Math.max(value.minimum, floor), value.token));

/** Decide admission from the exact consumer value. Alternate readings only inherit it. */
export function codexAdmittedReading(value: CodexLearnedValue): CodexTokenRange | undefined {
  if (value.text.length < value.minimum) return undefined;
  const reading = codexTrimReading(value.text);
  return reading.start === reading.end || codexSchemeWord(value.text.slice(reading.start, reading.end)) ? undefined : reading;
}

export function codexValueSpellings(value: CodexLearnedValue, trimmed: CodexTokenRange) {
  const { source, start } = value.spelling;
  const end = value.text.length;
  const endings = value.text.endsWith('\r\n') ? 2 : value.text.endsWith('\n') || value.text.endsWith('\r') ? 1 : 0;
  const candidates = [trimmed, { start: 0, end: end - endings }];
  if (codexCredentialConsumer(source.key).spelling === 'python-strip') candidates.push(pythonStrip(value.text));
  const readings = candidates.filter(({ start, end: stop }, index) => start < stop
    && (start !== 0 || stop !== end)
    && eligibleReading(value.text.slice(start, stop))
    && candidates.findIndex((span) => span.start === start && span.end === stop) === index);
  return codexSpellingForms(source, { start, end: start + end }, value.token, readings);
}

function eligibleReading(text: string): boolean {
  const { start, end } = codexTrimReading(text);
  return start < end && !codexSchemeWord(text.slice(start, end));
}
