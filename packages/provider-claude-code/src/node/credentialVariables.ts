// ------------------------------------------------------------------------------------------------
//                credentialVariables.ts - Claude Code's documented sign-in variables (checklist 6)
// ------------------------------------------------------------------------------------------------
// From Claude Code's environment-variable and authentication references (the repository copies in
// docs/integrations/agents/claude-code/, and the WIF reference they link for ANTHROPIC_IDENTITY_TOKEN)
// and from the installed binary, which reads every name below. tests/credentialVariables.test.ts fails
// when a documented or binary credential variable is neither listed here nor excluded with a reason.

import {
  credentialFieldSpelling, credentialSpelling, jsonCredentialSpellings, sliceCredentialSpelling, type CredentialSpelling,
} from './credentialSpellings.js';

import {
  CLAUDE_CODE_CREDENTIAL_SOURCES, CLAUDE_CODE_DOCUMENTED_URL_VARIABLES, CLAUDE_CODE_SUBSTITUTION_ORIGINS, CLAUDE_CODE_SIGN_IN_VARIABLES,
  CLAUDE_CODE_HEADER_MAP_VARIABLES, CLAUDE_CODE_OTEL_HEADER_VARIABLES, type CredentialEntrySource, type CredentialSubstitutionSource,
  type CredentialOpaqueSource, type CredentialUrlSource, type CredentialUrlVariable,
} from './credentialSources.js';
import { otelHeaderFields, rawOtelSpellings } from './credentialOtel.js';
import { claudeCodeNameKind, credentialReadings, hasCredentialText, isCredentialKind } from './credentialGrammar.js';
import { classifyCredentialEntry, qualifiesCredential, type CredentialMatch } from './credentialClassification.js';
import { credentialRangeSpellings, type CredentialOriginSpan, type CredentialText } from './credentialProvenance.js';
import type { ClaudeCodeSubstitution } from './configurationFiles.js';
import { CREDENTIAL_LENGTH, GENUINE_SCHEME, claudeCodeValueRules, unexpanded } from './credentialReferences.js';
export { claudeCodeNameKind } from './credentialGrammar.js';
export { CREDENTIAL_LENGTH as CLAUDE_CODE_CREDENTIAL_LENGTH, claudeCodeValueRules } from './credentialReferences.js';
export * from './credentialSources.js';

declare const LEARNED: unique symbol;
/**
 * A value the guard may learn. Only this module produces one (its value rules, and the two producers below), and the guard's learning
 * entry points take nothing else, so the typecheck proves that no other module decides what is learned.
 */
export type ClaudeCodeOpaqueValue = string & { readonly [LEARNED]: true };
type CredentialRange = Readonly<{ tokenStart: number; tokenEnd: number }>;
type CredentialReading = Readonly<{ text: string; prefixMinimum: number }>;
export type ClaudeCodeProtection = string | (Readonly<{ text: string }> & CredentialRange) | CredentialReading;
export type ClaudeCodeLearnedValue = ClaudeCodeOpaqueValue | (Readonly<{ text: ClaudeCodeOpaqueValue }> & CredentialRange & Readonly<{ readings?: false }>);
export const claudeCodeLearnedText = (value: ClaudeCodeProtection): string => typeof value === 'string' ? value : value.text;
const learned = (value: string) => value as ClaudeCodeOpaqueValue;

/** A protected genuine-scheme scalar carries token bounds even when no name or token-length rule selected it. */
function learnedProtection(value: string, token?: CredentialMatch['token']): ClaudeCodeLearnedValue {
  if (token) return { text: learned(value), tokenStart: token.start, tokenEnd: token.end };
  const tail = GENUINE_SCHEME.exec(value)?.[2];
  const end = value.trimEnd().length;
  return tail ? { text: learned(value), tokenStart: end - tail.length, tokenEnd: end } : learned(value);
}

/** The documented sign-in variables an environment Claude Code launches with sets: protected at any length. */
export function claudeCodeSignInSecrets(env: Readonly<Record<string, string | undefined>>): readonly ClaudeCodeLearnedValue[] {
  return CLAUDE_CODE_SIGN_IN_VARIABLES.flatMap((name) => claudeCodeOpaqueSecrets(name, env[name], credentialFieldSpelling(env, name)));
}

/** A value the application declares or configures as a credential (an API key, `extraSecretValues`): protected whole, at any length. */
export function claudeCodeDeclaredSecret(value: string): ClaudeCodeLearnedValue {
  return claudeCodeDeclaredValue('option.apiKey', value);
}

export function claudeCodeDeclaredValue(source: 'option.apiKey' | 'option.extraSecretValues' | 'key.unlocked', value: string): ClaudeCodeLearnedValue {
  const { grammar } = CLAUDE_CODE_CREDENTIAL_SOURCES[source];
  switch (grammar) {
    case 'declared': return learnedProtection(value);
  }
}

/** A private key the background unlocker opened with a protected passphrase (keyUnlocking.ts): each of its PEM forms, whole. */
export function claudeCodeOpenedKey(forms: readonly string[]): readonly ClaudeCodeLearnedValue[] {
  // Each worker PEM export ends in LF. Keep its exact form and let the guard handle its readings.
  return claudeCodeJsonCredentialForms(forms.filter((form) => form.endsWith('\n'))
    .map((form) => claudeCodeDeclaredValue('key.unlocked', form)));
}

/** The spelling of a classified value, including its recorded scheme-token boundaries. */
function writtenValue(entry: ClaudeCodeLearnedValue, spelling: CredentialSpelling): ClaudeCodeLearnedValue {
  const text = learned(spelling.text);
  const tokenStart = typeof entry === 'string' ? 0 : spelling.offsets[entry.tokenStart]!;
  const tokenEnd = typeof entry === 'string' ? text.length : spelling.offsets[entry.tokenEnd]!;
  if (typeof entry === 'string' && credentialReadings(text).length === 0) return text;
  return { text, tokenStart, tokenEnd, readings: false };
}

/** Only the exact value contributes continuations. Each reading inherits its parent's prefix threshold. */
export function claudeCodeProtectionForms(entry: ClaudeCodeLearnedValue, encode?: (text: string) => string): ClaudeCodeProtection[] {
  const value = claudeCodeLearnedText(entry);
  if (!hasCredentialText(value)) return [];
  const text = encode ? encode(value) : value;
  const position = (offset: number) => encode ? encode(value.slice(0, offset)).length : offset;
  const start = typeof entry === 'string' ? 0 : position(entry.tokenStart);
  const end = typeof entry === 'string' ? text.length : position(entry.tokenEnd);
  const half = Math.ceil((end - start) / 2);
  const readings = typeof entry === 'string' || entry.readings !== false ? credentialReadings(value) : [];
  return [start === 0 && end === text.length ? text : { text, tokenStart: start, tokenEnd: end },
    ...readings.map(({ text: reading, offset }) => ({
      text: encode ? encode(reading) : reading, prefixMinimum: Math.max(0, start - position(offset)) + half,
    }))];
}

/** JSON spellings, and derived credentials such as a key's PEM or a URL's Basic token. */
export function claudeCodeLearnedForms(values: readonly ClaudeCodeLearnedValue[], forms: (value: string) => readonly string[], encoding?: 'query')
  : readonly ClaudeCodeLearnedValue[] {
  return values.flatMap((entry) => {
    const text = claudeCodeLearnedText(entry);
    if (!hasCredentialText(text)) return [];
    return [entry, ...forms(text).filter((form) => form !== text).map((form) => {
      const spelling = encoding ? credentialSpelling(text, form, encoding)
        : credentialSpelling(text, form, 'json') ?? credentialSpelling(text, form, 'percent');
      return spelling ? writtenValue(entry, spelling) : learnedProtection(form);
    })];
  });
}

/** URLSearchParams encodes the exact OAuth field. The other entries are already-written aliases. */
export function claudeCodeFormCredentialForms(values: readonly ClaudeCodeLearnedValue[]): readonly ClaudeCodeLearnedValue[] {
  const [exact, ...written] = values;
  if (exact === undefined) return [];
  return [...claudeCodeLearnedForms([exact], (value) => [new URLSearchParams([['v', value]]).toString().slice(2)], 'query'), ...written];
}

/** A classified value's standard and exact recorded JSON spellings. */
export function claudeCodeJsonCredentialForms(values: readonly ClaudeCodeLearnedValue[], written?: CredentialSpelling): ClaudeCodeLearnedValue[] {
  return [...new Set(values.filter((entry) => hasCredentialText(claudeCodeLearnedText(entry)))
    .flatMap((entry) => [entry, ...jsonCredentialSpellings(claudeCodeLearnedText(entry), written)
    .map((spelling) => writtenValue(entry, spelling))]))];
}

/* Raw store entries and ambient credential variables are literal bytes, including reference-shaped spellings (D59). */
export function claudeCodeStoredValueSecrets(value: string): readonly ClaudeCodeLearnedValue[] {
  return qualifiesCredential(value) ? [learnedProtection(value)] : [];
}

export function claudeCodeOpaqueSecrets(source: CredentialOpaqueSource, value: unknown, written?: CredentialSpelling): readonly ClaudeCodeLearnedValue[] {
  if (typeof value !== 'string' || !hasCredentialText(value)) return [];
  const values = CLAUDE_CODE_CREDENTIAL_SOURCES[source].grammar === 'documented' ? [learnedProtection(value)] : claudeCodeStoredValueSecrets(value);
  return written ? claudeCodeJsonCredentialForms(values, written) : values;
}

function classifiedRange(text: string, { start, end, token }: CredentialMatch): ClaudeCodeLearnedValue | undefined {
  const value = text.slice(start, end);
  if (!hasCredentialText(value)) return undefined;
  return learnedProtection(value, token && { start: token.start - start, end: token.end - start });
}

/** The only projection from classified effective ranges to values the guard can learn. */
function protectCredentialRanges(input: CredentialText, matches: readonly CredentialMatch[]): ClaudeCodeLearnedValue[] {
  const { text } = input;
  const entries = matches.flatMap((match) => {
    const entry = classifiedRange(text, match);
    return entry ? [{ entry, start: match.start, end: match.end }] : [];
  });
  const trimmedLength = text.trim().length;
  const encoded = [...entries].sort((left, right) => Number(right.end - right.start === trimmedLength)
    - Number(left.end - left.start === trimmedLength)).flatMap(({ entry, start, end }) =>
    credentialRangeSpellings(input, start, end).map((form) => writtenValue(entry, form)));
  return [...new Set([...entries.map(({ entry }) => entry), ...encoded])];
}

export function claudeCodeHeaderSecrets(name: string, value: unknown): readonly ClaudeCodeLearnedValue[] {
  return typeof value === 'string' ? headerSecrets(name, { text: value, syntax: value }, true) : [];
}

export function claudeCodeStoredHeaderSecrets(name: string, value: unknown, written?: CredentialSpelling): readonly ClaudeCodeLearnedValue[] {
  return typeof value === 'string' ? headerSecrets(name, { text: value, syntax: value, written }, false) : [];
}

function headerSecrets(name: string, input: CredentialText, filled: boolean, splitWords = false, keepPadding = false): ClaudeCodeLearnedValue[] {
  const { found } = classifyCredentialEntry(name, input.text, input.syntax, true, filled, splitWords, keepPadding);
  return protectCredentialRanges(input, found);
}

/** The standalone value of a variable used in a scalar position. */
function variableMatches(name: string, value: string, sensitive?: boolean, raw = false): CredentialMatch[] {
  if (!hasCredentialText(value)) return [];
  const kind = sensitive ? 'documented' : claudeCodeNameKind(name);
  const defaults = sensitive || raw ? undefined : unexpanded(value);
  if (defaults) return defaults.flatMap(({ name: inner, fallback, syntax, start }) => {
    const innerKind = claudeCodeNameKind(inner);
    const qualified = kind === 'documented' || innerKind === 'documented'
      || ((kind === 'credential' || innerKind === 'credential') && qualifiesCredential(fallback, syntax));
    return hasCredentialText(fallback) && qualified ? [{ start, end: start + fallback.length }] : [];
  });
  return kind === 'documented' || (kind === 'credential' && qualifiesCredential(value, raw ? undefined : value))
    ? [{ start: 0, end: value.length }] : [];
}

export function claudeCodeVariableSecret(name: string, value: string, sensitive?: boolean, raw = false): ClaudeCodeOpaqueValue | undefined {
  const match = variableMatches(name, value, sensitive, raw)[0];
  return match && learned(value.slice(match.start, match.end));
}

type Substitution = ClaudeCodeSubstitution & { readonly launch?: true };
const substitutionOrigin = (entry: Substitution) => CLAUDE_CODE_SUBSTITUTION_ORIGINS[
  entry.option ? 'plugin' : entry.launch ? 'launch' : entry.defaulted ? 'default' : 'settings'];
const kindOf = (entry: Substitution) => entry.sensitive ? 'documented' : claudeCodeNameKind(entry.name);

function classifySubstitutions(input: CredentialText, references: readonly Substitution[], kind: ReturnType<typeof claudeCodeNameKind>,
  header: boolean, scheme: string | undefined, token: CredentialMatch['token'], matches: CredentialMatch[]): ClaudeCodeLearnedValue[] {
  const expanded = references.flatMap((entry) => {
    const left = entry.sensitive || substitutionOrigin(entry) === 'raw' ? undefined : unexpanded(entry.value);
    return left ? left.flatMap(({ name, fallback, start }) => [entry.name, name].map((judged): Substitution => ({
      name: judged, value: fallback, defaulted: true, at: entry.at === undefined ? undefined : entry.at + start,
    }))) : [entry];
  });
  const kinds = [kind, ...expanded.map(kindOf)];
  const filled = expanded.some((entry) => !entry.defaulted);
  const named = kinds.some(isCredentialKind);
  if (!named && (!filled || (header ? kind !== 'unknown' : kinds.every((nameKind) => nameKind === 'ordinary')))) return [];
  const unplaced: ClaudeCodeLearnedValue[] = [];
  for (const entry of expanded) {
    const own = kindOf(entry);
    if (!hasCredentialText(entry.value) || (!named && !header && entry.defaulted)
      || (entry.value.trim() === scheme && !isCredentialKind(own))) continue;
    if (own !== 'documented' && !qualifiesCredential(entry.value, substitutionOrigin(entry) === 'raw' ? undefined : entry.value)) continue;
    const at = entry.at;
    if (at === undefined || input.text.slice(at, at + entry.value.length) !== entry.value) {
      unplaced.push(learnedProtection(entry.value));
      continue;
    }
    const end = at + entry.value.length;
    // A substituted copy of a classified range uses that range's token boundaries.
    if (!matches.some((match) => match.start === at && match.end === end)) {
      const sameValue = token && at === input.text.length - input.text.trimStart().length && end === input.text.trimEnd().length;
      const paddedWhole = token && at === 0 && end === input.text.length;
      matches.push({ start: at, end, ...(sameValue || paddedWhole ? { token } : {}) });
    }
  }
  return unplaced;
}

/** A map position is judged on the value Claude uses, with every reference's origin still attached. */
export function claudeCodeEntrySecrets(map: 'headers' | 'env', key: string, resolved: string, references: readonly Substitution[], syntax = resolved,
  written?: CredentialSpelling, origins?: readonly CredentialOriginSpan[]): readonly ClaudeCodeLearnedValue[] {
  return entrySecrets(map === 'headers', key, { text: resolved, syntax, written, origins }, references);
}

function entrySecrets(header: boolean, name: string, input: CredentialText, references: readonly Substitution[]): ClaudeCodeLearnedValue[] {
  const filled = header && references.some((entry) => !entry.defaulted
    && (entry.sensitive || substitutionOrigin(entry) === 'raw' || !unexpanded(entry.value)));
  const { found, scheme, token, kind } = classifyCredentialEntry(name, input.text, input.syntax, header, filled);
  const unplaced = classifySubstitutions(input, references, kind, header, scheme, token, found);
  return [...new Set([...protectCredentialRanges(input, found), ...unplaced])];
}

export function claudeCodeUrlCredential(source: CredentialUrlSource | 'mcp.query', location: 'password' | 'query', name: string,
  input: CredentialText, substitutions: readonly Substitution[] = [], basic?: string, variable?: CredentialUrlVariable): readonly ClaudeCodeLearnedValue[] {
  const { text, syntax } = input;
  if (location === 'query') return entrySecrets(false, name, input, substitutions);
  if (!hasCredentialText(text)) return [];
  const rules = syntax === undefined ? undefined : claudeCodeValueRules(text, syntax);
  const whole = !rules?.referenceOnly
    && (CLAUDE_CODE_CREDENTIAL_SOURCES[source].grammar === 'documented-url' || CLAUDE_CODE_DOCUMENTED_URL_VARIABLES.some((name) => name === variable) || qualifiesCredential(text, syntax));
  const matches = [
    ...(whole ? [{ start: 0, end: text.length }] : []),
    ...rules?.words.flatMap(({ fallback, syntax: word, start: at }) => qualifiesCredential(fallback, word)
      ? [{ start: at, end: at + fallback.length }] : []) ?? [],
  ];
  const classified = protectCredentialRanges(input, matches);
  return basic && classified.length && (whole || basic.length >= CREDENTIAL_LENGTH) ? [...classified, learnedProtection(basic)] : classified;
}

/** A reader supplies its source and the bytes, origins and encodings it observed. */
export function claudeCodeCredentialEntry(source: CredentialEntrySource, name: string, value: unknown, input: {
  readonly syntax?: string;
  readonly origins?: readonly CredentialOriginSpan[];
  readonly substitutions?: readonly Substitution[];
  readonly written?: CredentialSpelling;
} = {}): readonly ClaudeCodeLearnedValue[] {
  if (typeof value !== 'string') return [];
  const rule = CLAUDE_CODE_CREDENTIAL_SOURCES[source];
  const written = rule.spellings.includes('json') ? input.written : undefined;
  const text: CredentialText = { text: value, written, origins: input.origins,
    syntax: rule.origin === 'configured' ? input.syntax ?? value : undefined };
  return rule.grammar === 'filled-header' ? headerSecrets(name, text, true)
    : entrySecrets(rule.grammar !== 'environment', name, text, input.substitutions ?? []);
}

/** A scalar in which the source's interpolation placed a value. */
export function claudeCodeCredentialSubstitution(source: CredentialSubstitutionSource, entry: Substitution, input: CredentialText): readonly ClaudeCodeLearnedValue[] {
  const rule = CLAUDE_CODE_CREDENTIAL_SOURCES[entry.option ? 'mcp.pluginOption' : source];
  const matches = variableMatches(entry.name, entry.value, entry.sensitive, rule.origin === 'raw' || substitutionOrigin(entry) === 'raw');
  const at = entry.at;
  if (at === undefined || input.text.slice(at, at + entry.value.length) !== entry.value) {
    return protectCredentialRanges({ text: entry.value }, matches);
  }
  return protectCredentialRanges(input, matches.map(({ start, end }) => ({ start: at + start, end: at + end })));
}

/** Each custom-header value's position in the surrounding configuration scalar. */
export function claudeCodeHeaderMapSecrets(value: string, written?: CredentialSpelling): readonly ClaudeCodeLearnedValue[] {
  const forms = jsonCredentialSpellings(value, written);
  return [...value.matchAll(/[^\n]+/gu)].flatMap((line) => {
    const colon = line[0].indexOf(':');
    if (colon < 0) return [];
    const name = line[0].slice(0, colon).trim();
    if (!name) return [];
    const raw = line[0].slice(colon + 1);
    const field = raw.trim();
    const start = line.index + colon + 1 + raw.length - raw.trimStart().length;
    return headerSecrets(name, { text: field, syntax: field,
      spellings: forms.map((form) => sliceCredentialSpelling(form, start, start + field.length)) }, true);
  });
}

/** Protect only each exporter map's selected entries, with their original written spellings. */
export function claudeCodeOtelHeaderSecrets(value: string, written?: CredentialSpelling, includeRaw = false): readonly ClaudeCodeLearnedValue[] {
  return otelHeaderFields(value, written, includeRaw).flatMap((field) => {
    const { name, text, spellings, decoded } = field;
    if (!decoded) return headerSecrets(name, { text, syntax: text, spellings }, true, true, true);

    const { found } = classifyCredentialEntry(decoded.name, decoded.text, decoded.text, true, true, true, true);
    const raw = rawOtelSpellings(field, decoded);
    return found.flatMap((match) => {
      const entry = classifiedRange(decoded.text, match);
      if (!entry) return [];
      const whole = match.start === 0 && match.end === decoded.text.length;
      return raw.map((spelling) => writtenValue(entry, whole ? spelling : sliceCredentialSpelling(spelling, match.start, match.end)));
    });
  });
}

/** The secrets in every header map `env` sets, each parsed as its reader parses it. */
export function claudeCodeHeaderVariableSecrets(env: Readonly<Record<string, string | undefined>>)
  : readonly ClaudeCodeLearnedValue[] {
  return [...CLAUDE_CODE_HEADER_MAP_VARIABLES, ...CLAUDE_CODE_OTEL_HEADER_VARIABLES].flatMap((name) => {
    const value = env[name];
    if (!value) return [];
    const written = credentialFieldSpelling(env, name);
    return CLAUDE_CODE_CREDENTIAL_SOURCES[name].grammar === 'header-map'
      ? claudeCodeHeaderMapSecrets(value, written) : claudeCodeOtelHeaderSecrets(value, written, name === 'OTEL_EXPORTER_OTLP_HEADERS');
  });
}
