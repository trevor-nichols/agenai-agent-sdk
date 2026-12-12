import { jsonCredentialSpellings, sliceCredentialSpelling, type CredentialSpelling } from './credentialSpellings.js';

/** A contiguous run of effective UTF-16 units from one source. Decoders carry their own boundary map to these runs. */
export interface CredentialOriginSpan {
  readonly raw?: true;
  readonly kind: 'literal' | 'default' | 'variable';
  readonly start: number;
  readonly end: number;
  readonly source: string;
  readonly from: number;
  readonly written?: CredentialSpelling;
}

const projectedFields = new WeakMap<object, Map<string, readonly CredentialOriginSpan[]>>();

/** Carry source coordinates for fields changed by a native configuration pass before interpolation. */
export function recordCredentialFieldOrigins(owner: object, key: string, origins: readonly CredentialOriginSpan[]): void {
  const fields = projectedFields.get(owner);
  if (fields) fields.set(key, origins);
  else projectedFields.set(owner, new Map([[key, origins]]));
}

export function projectedCredentialFieldOrigins(owner: object, key: string | number): readonly CredentialOriginSpan[] | undefined {
  return projectedFields.get(owner)?.get(String(key));
}

/** Retain the original coordinates when a native pass copies part of an earlier pass. */
export function copyCredentialOrigins(spans: readonly CredentialOriginSpan[], from: number, to: number, start: number): CredentialOriginSpan[] {
  return spans.flatMap((span) => {
    const left = Math.max(from, span.start);
    const right = Math.min(to, span.end);
    return left < right ? [{ ...span, start: start + left - from, end: start + right - from, from: span.from + left - span.start }] : [];
  });
}

/** Trace a whole range to its written scalar only when all of its units still occupy one contiguous interval there. */
export function credentialOrigin(spans: readonly CredentialOriginSpan[], start: number, end: number) {
  const parts = copyCredentialOrigins(spans, start, end, 0);
  const first = parts[0];
  if (!first || first.start !== 0 || parts.at(-1)?.end !== end - start) return undefined;
  if (!parts.every((span, index) => span.source === first.source && span.written === first.written && span.from === first.from + span.start
    && (index === 0 || parts[index - 1]?.end === span.start))) return undefined;
  return { source: first.source, from: first.from, written: first.written };
}

/** The layers between a decoded value and the scalar in which the harness received its input. */
export interface CredentialText {
  readonly text: string;
  readonly syntax?: string;
  readonly written?: CredentialSpelling;
  readonly spellings?: readonly CredentialSpelling[];
  readonly origins?: readonly CredentialOriginSpan[];
  readonly encoded?: Readonly<{ start: number; spelling?: CredentialSpelling }>;
}

/** Project a classified range through parser boundaries, expansion runs and the original JSON escapes. */
export function credentialRangeSpellings(input: CredentialText, start: number, end: number): CredentialSpelling[] {
  const { text, written, origins, encoded } = input;
  const forms = [...(input.spellings ?? []), ...jsonCredentialSpellings(text, written)]
    .map((form) => sliceCredentialSpelling(form, start, end));
  if (origins) {
    const from = encoded ? encoded.start + (encoded.spelling?.offsets[start] ?? start) : start;
    const to = encoded ? encoded.start + (encoded.spelling?.offsets[end] ?? end) : end;
    const origin = credentialOrigin(origins, from, to);
    if (origin) {
      const mapped = encoded?.spelling && sliceCredentialSpelling(encoded.spelling, start, end);
      for (const form of jsonCredentialSpellings(origin.source, origin.written)) {
        const slice = sliceCredentialSpelling(form, origin.from, origin.from + to - from);
        forms.push(mapped ? { text: slice.text, offsets: mapped.offsets.map((offset) => slice.offsets[offset]!) } : slice);
      }
    }
  }
  return forms.filter((form) => form.text !== text.slice(start, end));
}
