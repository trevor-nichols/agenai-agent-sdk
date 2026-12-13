import { openCodeJsonSpelling } from './ambient/json.js';
import { OPENCODE_REFERENCE } from './configurationDocuments.js';
import type { OpenCodeWrittenCredential } from './credentialSources.js';
import { openCodeParsedUrl, openCodeUrlQueryOuter, openCodeUrlQueryValues } from './credentialUrls.js';
import type { OpenCodeWrittenRange } from './credentialValue.js';

export type OpenCodeConfigurationSpellings = ReadonlyMap<string, readonly OpenCodeWrittenCredential<'json' | 'percent'>[]>;
type WrittenIndex = Map<string, OpenCodeWrittenCredential<'json' | 'percent'>[]>;

// An unfinished comment consumes the rest of the file. An unfinished string ends at the next CR or LF.
const LITERALS = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"((?:[^"\\\r\n]|\\[\s\S])*)("|(?=[\r\n]|$))/gu;

function* lexicalLiterals(source: string) {
  for (const [, literal, closingQuote] of source.matchAll(LITERALS)) {
    if (closingQuote === '"') yield literal!;
  }
}

/** Index authored spellings by value. Without an accepted token map, recover the file's lexical literals. */
export function openCodeConfigurationSpellings(source: string | undefined, literals?: readonly string[]): WrittenIndex {
  const readings: WrittenIndex = new Map();
  if (!source) return readings;
  const seen = new Set<string>();
  const add = (value: string, forms: readonly OpenCodeWrittenCredential<'json' | 'percent'>[]) => {
    const variants = forms.filter(({ text }) => text !== value);
    if (variants.length > 0) readings.set(value, [...readings.get(value) ?? [], ...variants]);
  };
  for (const literal of literals ?? lexicalLiterals(source)) {
    if (!literal || seen.has(literal)) continue;
    seen.add(literal);
    const escaped = literal.includes('\\');
    if (!escaped && !literal.includes('?')) continue;
    let value: string;
    try { value = escaped ? JSON.parse(`"${literal}"`) as string : literal; } catch { continue; }
    const json = escaped ? openCodeJsonSpelling(literal, value) : undefined;
    if (json) add(value, [json]);
    const query = value.indexOf('?');
    if (query < 0) continue;
    // If substitution supplies the URL prefix, decode the suffix using its original authored offsets.
    const prefix = value.slice(0, query);
    const parsed = openCodeParsedUrl(value) ?? (prefix.match(OPENCODE_REFERENCE)
      ? openCodeParsedUrl(`https://fixture.invalid/${value.slice(query)}`) : undefined);
    if (!parsed) continue;
    for (const part of openCodeUrlQueryValues(value, parsed, json ? [json] : [])) {
      add(part.value, part.spellings.filter((spelling): spelling is OpenCodeWrittenCredential<'json' | 'percent'> => spelling.encoding !== 'ini'));
    }
  }
  return readings;
}

/** Project an unchanged part of the accepted URL back into its authored JSON token, including after a supplied "?". */
export function openCodeIndexResolvedUrl(readings: WrittenIndex, url: string,
  { template, ranges }: Readonly<{ template: string; ranges: readonly OpenCodeWrittenRange[] }>): void {
  const outer = readings.get(template)?.filter(({ encoding }) => encoding === 'json');
  if (!outer?.length) return;
  const parsed = openCodeParsedUrl(url);
  if (!parsed || !ranges.length) return;
  for (const { value, written, from, to } of openCodeUrlQueryValues(url, parsed)) {
    const unchanged = ranges.find(({ span: [start, end] }) => from >= start && to <= end);
    if (!written || !unchanged) continue;
    const offset = unchanged.writtenStart + from - unchanged.span[0];
    const forms = outer.map((json) => ({ ...openCodeUrlQueryOuter(written, offset, json), encoding: 'json' as const }))
      .filter(({ text }) => text !== value);
    if (forms.length) readings.set(value, [...readings.get(value) ?? [], ...forms]);
  }
}
