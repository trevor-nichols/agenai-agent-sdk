// ------------------------------------------------------------------------------------------------
//                json.ts - A JSON credential store as its library parses it, its maps by the literal and header rules, and each learned string as the file writes it (item 6) - Dependencies: credentialRoutes
// ------------------------------------------------------------------------------------------------

import type { OpenCodeCredentialObservation, OpenCodeWrittenCredential } from '../credentialSources.js';
import { OPENCODE_CREDENTIAL_SOURCES } from '../credentialSources.js';
import { openCodeNameClass } from '../credentialNames.js';

export type OpenCodeJson = Readonly<Record<string, unknown>>;

export const openCodeJsonRecord = (value: unknown): OpenCodeJson | undefined => (value !== null && typeof value === 'object' && !Array.isArray(value)
  ? value as OpenCodeJson : undefined);
export const openCodeJsonStrings = (values: readonly unknown[]): string[] => values.filter((value): value is string => typeof value === 'string' && value !== '');

/** What the literal rule's name classifier calls a field of this name: a credential (`apiKey`, `idToken`), configuration (`tokenEndpoint`) or neither. */
export const openCodeFieldClass = (name: string) => openCodeNameClass(name, 'field');

/** A store's header entries as read by its library. */
export function openCodeJsonHeaders(source: 'googleHeader' | 'claudeMcpHeader', map: unknown): OpenCodeCredentialObservation[] {
  return Object.entries(openCodeJsonRecord(map) ?? {}).flatMap(([name, value]) =>
    typeof value === 'string' ? [{ source, value, entry: { name, mode: 'entry' } }] : []);
}

/** Keep credential map entry names so the guard can classify their scheme and whole value together. */
export function openCodeJsonEntries(source: 'serviceEnvironment' | 'claudeMcpEnvironment' | 'claudeSettingsEnvironment'
  | 'hostEnvironment' | 'openCodeAuthMetadata' | 'savedAccountMetadata',
  map: unknown): OpenCodeCredentialObservation[] {
  const nameKind = source === 'openCodeAuthMetadata' || source === 'savedAccountMetadata' ? 'field' : 'environment';
  return Object.entries(openCodeJsonRecord(map) ?? {}).flatMap(([name, value]) =>
    typeof value === 'string' ? [{ source, value, entry: { name, mode: 'entry', nameKind } }] : []);
}

/** Attach the exact JSON spellings to each decoded observation that accepts them. */
export function openCodeWithJsonSpellings(observations: readonly OpenCodeCredentialObservation[], texts: readonly string[]): OpenCodeCredentialObservation[] {
  const spellings = openCodeJsonSpellings(texts, openCodeJsonStrings(observations.map(({ value }) => value)));
  return observations.map((observation) => {
    if (typeof observation.value !== 'string') return observation;
    const forms = spellings.get(observation.value);
    if (!forms || !OPENCODE_CREDENTIAL_SOURCES[observation.source].written.some((encoding) => encoding === 'json')) return observation;
    return { ...observation, spellings: [...observation.spellings ?? [], ...forms] } as OpenCodeCredentialObservation;
  });
}

/** Every string a JSON value holds, at any depth and never a key: a credential field's, or a map of secrets'. */
export function openCodeJsonLeaves(document: unknown): string[] {
  const leaves: string[] = [];
  const pending: unknown[] = [document];
  while (pending.length > 0) {
    const value = pending.pop();
    if (typeof value === 'string') {
      if (value) leaves.push(value);
    } else if (value !== null && typeof value === 'object') pending.push(...Object.values(value));
  }
  return leaves;
}

export function openCodeJsonParsed(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A JSON string literal as written: its quotes and whatever escapes it spells. */
const LITERAL = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"((?:[^"\\]|\\.)*)"/gu;
/** A JSON number literal, past the strings and comments that could hold digits. */
const NUMBER = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;

/** The number literals the texts write for `value` where its `String()` reads otherwise (past 2^53, an exponent). */
export function openCodeJsonNumberLiterals(texts: readonly string[], value: number): string[] {
  const sent = String(value);
  return [...new Set(texts.flatMap((text) => [...text.matchAll(NUMBER)].map(([literal]) => literal)
    .filter((literal) => /^-?\d/u.test(literal) && literal !== sent && Number(literal) === value)))];
}

/**
 * What a printed document shows of a value its consumer converts to text, beside that text: the number literal it
 * writes, or each string an array holds (whose own escapes the document's JSON spellings then cover).
 */
export function openCodeJsonWritten(value: unknown, texts: readonly string[]): string[] {
  if (typeof value === 'number') return openCodeJsonNumberLiterals(texts, value);
  return Array.isArray(value) ? openCodeJsonLeaves(value) : [];
}

/** One JSON source unit per decoded UTF-16 unit, including a JSON encoder's optional escapes. */
const JSON_UNITS = /\\(?:u[\da-fA-F]{4}|.)|[^\\]/gs;

/** An exact source span for a known decoding. */
export function openCodeJsonSpelling(text: string, value: string): OpenCodeWrittenCredential<'json'> | undefined {
  if (text === value || openCodeJsonParsed(`"${text}"`) !== value) return undefined;
  return { text, encoding: 'json', offsets: [0, ...[...text.matchAll(JSON_UNITS)].map((unit) => unit.index + unit[0].length)] };
}

export function openCodeJsonSpellings(texts: readonly string[], values: readonly string[]): ReadonlyMap<string, readonly OpenCodeWrittenCredential<'json'>[]> {
  const wanted = new Set(values);
  const seen = new Set<string>();
  const written = new Map<string, OpenCodeWrittenCredential<'json'>[]>();
  if (wanted.size === 0) return written;
  for (const text of texts) {
    for (const [, raw] of text.matchAll(LITERAL)) {
      if (!raw || !raw.includes('\\') || seen.has(raw)) continue;
      seen.add(raw);
      const value = openCodeJsonParsed(`"${raw}"`);
      if (typeof value !== 'string' || !wanted.has(value)) continue;
      const forms = written.get(value) ?? [];
      const spelling = openCodeJsonSpelling(raw, value);
      if (spelling) forms.push(spelling);
      written.set(value, forms);
    }
  }
  return written;
}
