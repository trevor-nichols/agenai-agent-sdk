import {
  composeCredentialSpelling, credentialSpelling, jsonCredentialSpellings, sliceCredentialSpelling, type CredentialSpelling,
} from './credentialSpellings.js';

interface HeaderField {
  readonly name: string;
  readonly text: string;
  readonly spellings: readonly CredentialSpelling[];
}

type DecodedHeader = HeaderField & Readonly<{ percent?: CredentialSpelling }>;
type SelectedHeader = HeaderField & Readonly<{ decoded?: DecodedHeader }>;

/** A trimmed field and its coordinates in the environment scalar the parser consumed. */
function field(pair: string, index: number, equals: number, spellings: readonly CredentialSpelling[]) {
  const raw = pair.slice(equals + 1);
  const text = raw.trim();
  const start = index + equals + 1 + raw.length - raw.trimStart().length;
  return { text, spellings: spellings.map((form) => sliceCredentialSpelling(form, start, start + text.length)) };
}

/** baggage's percent decoding applies only to the key and the value before metadata. */
function baggage(pair: string, index: number, spellings: readonly CredentialSpelling[]): DecodedHeader | undefined {
  const beforeMetadata = pair.split(';', 1)[0]!;
  const equals = beforeMetadata.indexOf('=');
  if (equals <= 0) return undefined;
  const key = beforeMetadata.slice(0, equals).trim();
  const source = field(beforeMetadata, index, equals, spellings);
  if (!key || !source.text) return undefined;
  let name: string;
  let text: string;
  try {
    name = decodeURIComponent(key);
    text = decodeURIComponent(source.text);
  } catch {
    return undefined;
  }
  if (!name.trim() || name === '__proto__') return undefined;
  const percent = credentialSpelling(text, source.text, 'percent');
  return { name, text, percent, spellings: percent ? [percent, ...source.spellings.map((form) => composeCredentialSpelling(percent, form))]
    : source.spellings };
}

/** Claude's global exporter also parses a raw map. Both parsers assign accepted pairs by exact name. */
export function otelHeaderFields(value: string, written: CredentialSpelling | undefined, includeRaw: boolean): SelectedHeader[] {
  const spellings = jsonCredentialSpellings(value, written);
  const baggageFields = new Map<string, HeaderField>();
  const rawFields = new Map<string, SelectedHeader>();
  for (const { 0: pair, index } of value.matchAll(/[^,]+/gu)) {
    const decoded = baggage(pair, index, spellings);
    if (decoded) baggageFields.set(decoded.name, decoded);
    if (includeRaw) {
      const equals = pair.indexOf('=');
      if (equals <= 0) continue;
      const name = pair.slice(0, equals).trim();
      if (name && name !== '__proto__') rawFields.set(name, { name, ...field(pair, index, equals, spellings), decoded });
    }
  }
  return [...baggageFields.values(), ...rawFields.values()];
}

/** A raw field can extend past the decoded field's last unit. Its original token ranges still end before the properties. */
export function rawOtelSpellings(raw: HeaderField, decoded: DecodedHeader): CredentialSpelling[] {
  const exact = { text: raw.text, offsets: decoded.percent?.offsets ?? Array.from({ length: decoded.text.length + 1 }, (_, index) => index) };
  return [exact, ...raw.spellings.map((spelling) => composeCredentialSpelling(exact, spelling))];
}
