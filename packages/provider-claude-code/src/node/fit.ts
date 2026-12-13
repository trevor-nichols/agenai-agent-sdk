// ------------------------------------------------------------------------------------------------
//                fit.ts - The one fitter for every published text field (D56, checklist 6)
// ------------------------------------------------------------------------------------------------
// A field is settled whole first (credentials.ts), so what reaches the fitter is published text: units
// that are code points of ordinary text, or atomic parts, a placeholder, a display policy's projection or
// a structural value of a native schema, whose spans come from the settlement or the composition, never
// from searching their text. The bound cuts only between units, so the result is a prefix of the full
// value's published form and never shows more than D56 publishes for it. Atomic units make "this prefix
// fits" monotone, so taking units while they fit is maximal. Postconditions (property-tested in
// tests/credentialFit.test.ts): a prefix of the published form cut between units; within the bound; a
// canonical field without surrounding whitespace; atomic parts whole; no unit dropped that would fit.
// The fitter's result is a `ClaudeCodeFitted`, a distinct type that carries its atomic spans from the
// fitter to publication (checklist 6). Nothing is ever looked up by its content: a string that reaches
// publication is raw, whatever it equals.

declare const publishedText: unique symbol;

/** `structural`: a native schema's `const`, enum member, default or property name, published byte for byte. */
export type ClaudeCodePartKind = 'text' | 'placeholder' | 'projection' | 'structural';

export interface ClaudeCodePublishedPart {
  readonly text: string;
  readonly kind: ClaudeCodePartKind;
}

/** Published text as units. Built only from a settlement, provider-written text, a projection or a structural value. */
export type ClaudeCodePublishedText = readonly ClaudeCodePublishedPart[] & { readonly [publishedText]: true };

export interface ClaudeCodeSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: Exclude<ClaudeCodePartKind, 'text'>;
}

export type ClaudeCodeFitUnit = 'utf16' | 'utf8';
/** `both`: a canonical field; `end`: a composed field keeps its leading text. */
export type ClaudeCodeTrim = 'none' | 'end' | 'both';

const published = (parts: readonly ClaudeCodePublishedPart[]) => parts.filter((part) => part.text !== '') as unknown as ClaudeCodePublishedText;

/** A settlement's segments (credentials.ts): each placeholder atomic. */
export const claudeCodeSettledText = (segments: readonly Readonly<{ text: string; placeholder: boolean }>[]): ClaudeCodePublishedText =>
  published(segments.map((segment) => ({ text: segment.text, kind: segment.placeholder ? 'placeholder' : 'text' })));
/** Text the provider writes itself: it carries no native value. */
export const claudeCodeProviderText = (text: string): ClaudeCodePublishedText => published([{ text, kind: 'text' }]);
/** A display policy's projection: published whole or left out. */
export const claudeCodeProjectionText = (text: string): ClaudeCodePublishedText => published([{ text, kind: 'projection' }]);
/** A structural value of a native schema: never judged, published byte for byte or left out. */
export const claudeCodeStructuralText = (text: string): ClaudeCodePublishedText => published([{ text, kind: 'structural' }]);
export const joinClaudeCodePublished = (...parts: readonly ClaudeCodePublishedText[]): ClaudeCodePublishedText => published(parts.flat());

const FITTER = Symbol('fitter');
/** The type's mark, shared by every copy of this module in a process (source and build). */
const FITTED_BRAND = Symbol.for('agen-ai.provider-claude-code.fitted-text');

/** Text the fitter produced, with its atomic spans: the only text a published field carries. */
export class ClaudeCodeFitted {
  readonly text: string;
  readonly spans: readonly ClaudeCodeSpan[];
  readonly parts: ClaudeCodePublishedText;
  readonly [FITTED_BRAND] = true;

  constructor(token: typeof FITTER, parts: ClaudeCodePublishedText) {
    if (token !== FITTER) throw new TypeError('Only the fitter makes fitted text.');
    const spans: ClaudeCodeSpan[] = [];
    let text = '';
    for (const part of parts) {
      if (part.kind !== 'text') spans.push({ start: text.length, end: text.length + part.text.length, kind: part.kind });
      text += part.text;
    }
    this.text = text;
    this.spans = Object.freeze(spans);
    this.parts = Object.freeze(parts);
    Object.freeze(this);
  }
}

export const isClaudeCodeFitted = (value: unknown): value is ClaudeCodeFitted =>
  typeof value === 'object' && value !== null && (value as { [FITTED_BRAND]?: unknown })[FITTED_BRAND] === true;

/** Provider text around fitted texts (each kept with its atomic parts), fitted as one. */
export function claudeCodeJoinFitted(...pieces: readonly (string | ClaudeCodeFitted)[]): ClaudeCodeFitted {
  const parts = pieces.map((piece) => (typeof piece === 'string' ? claudeCodeProviderText(piece) : piece.parts));
  return fitClaudeCodePublished(joinClaudeCodePublished(...parts), Number.POSITIVE_INFINITY).fitted;
}

/** Provider-written text as fitted text: it carries no native value. */
export function claudeCodeProviderFitted(text: string): ClaudeCodeFitted {
  return fitClaudeCodePublished(claudeCodeProviderText(text), Number.POSITIVE_INFINITY).fitted;
}

/** A fitted text, or nothing for an empty one (a protocol field that must not be blank is then left out or given its fallback). */
export const claudeCodeNonEmpty = (fitted: ClaudeCodeFitted | undefined): ClaudeCodeFitted | undefined => (fitted?.text ? fitted : undefined);

const measure = (text: string, unit: ClaudeCodeFitUnit) => (unit === 'utf8' ? Buffer.byteLength(text, 'utf8') : text.length);

/** One edge's whitespace off: text and projections are trimmed, a structural value with whitespace at that edge is left out. */
function trimEdge(parts: ClaudeCodePublishedPart[], end: boolean): string {
  let removed = '';
  while (parts.length > 0) {
    const part = end ? parts.at(-1)! : parts[0]!;
    const text = end ? part.text.trimEnd() : part.text.trimStart();
    if (text === part.text) break;
    if (part.kind === 'structural' || text === '') {
      removed += part.text;
      if (end) parts.pop(); else parts.shift();
      continue;
    }
    removed += end ? part.text.slice(text.length) : part.text.slice(0, part.text.length - text.length);
    if (end) parts[parts.length - 1] = { ...part, text }; else parts[0] = { ...part, text };
    break;
  }
  return removed;
}

/** Surrounding whitespace off a published text, never inside an atomic part beyond its own edges. */
export function trimClaudeCodePublished(text: ClaudeCodePublishedText): ClaudeCodePublishedText {
  const parts = [...text];
  trimEdge(parts, false);
  trimEdge(parts, true);
  return published(parts);
}

/**
 * The longest prefix of `text` within `maximum`, cut only between units, as fitted text; `truncated` when anything but trimmed
 * whitespace was left out.
 */
export function fitClaudeCodePublished(text: ClaudeCodePublishedText, maximum: number, trim: ClaudeCodeTrim = 'none',
  unit: ClaudeCodeFitUnit = 'utf16'): Readonly<{ fitted: ClaudeCodeFitted; truncated: boolean }> {
  const parts = trim === 'both' ? [...trimClaudeCodePublished(text)] : [...text];
  const kept: ClaudeCodePublishedPart[] = [];
  let used = 0;
  let rest = '';
  for (const [index, part] of parts.entries()) {
    if (part.kind !== 'text') {
      const size = measure(part.text, unit);
      if (used + size > maximum) { rest = parts.slice(index).map((entry) => entry.text).join(''); break; }
      kept.push(part);
      used += size;
      continue;
    }
    let offset = 0;
    for (const point of part.text) {
      const size = measure(point, unit);
      if (used + size > maximum) break;
      used += size;
      offset += point.length;
    }
    if (offset > 0) kept.push({ text: part.text.slice(0, offset), kind: 'text' });
    if (offset < part.text.length) { rest = part.text.slice(offset) + parts.slice(index + 1).map((entry) => entry.text).join(''); break; }
  }
  const removed = trim === 'none' ? '' : trimEdge(kept, true);
  return { fitted: new ClaudeCodeFitted(FITTER, published(kept)), truncated: trim === 'none' ? rest !== '' : (removed + rest).trim() !== '' };
}
