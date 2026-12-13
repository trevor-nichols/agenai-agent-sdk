// The native views and the public view match the same raw characters. A replacement
// changes how those characters leave the queue without changing what either view reads.

import { createHash, type Hash } from 'node:crypto';

const REDACTED = '[REDACTED]';
/** Under any name, these scheme words as registered teach the token after them, at credential length; no other word does. */
const AUTHORIZATION_SCHEME = /^(?:Bearer|Basic|Token|ApiKey|Api-Key|Api-Token|DPoP)[ \t]+([^\p{White_Space}]{16,})$/du;

export const codexAuthorizationToken = (value: string) => codexMatchedSchemeToken(AUTHORIZATION_SCHEME.exec(value));

export interface CodexSchemeToken {
  readonly text: string;
  readonly range: CodexTokenRange;
}

/** A capture of a scheme matcher, with its positions in the matched value. */
export function codexMatchedSchemeToken(match: RegExpExecArray | null, group = 1): CodexSchemeToken | undefined {
  const text = match?.[group];
  const range = match?.indices?.[group];
  return text === undefined || range === undefined ? undefined : { text, range: { start: range[0], end: range[1] } };
}

/** Each written spelling and the independent spans the held-prefix threshold measures within it. A missing entry measures the whole spelling. */
export type CodexCredentialValues = readonly string[] & { readonly measuredSpans?: ReadonlyMap<string, readonly CodexMeasuredSpan[]> };

export interface CodexTokenRange {
  readonly start: number;
  readonly end: number;
}

/** A reading inherits its exact spelling's thresholds, in text units and stderr bytes. */
export interface CodexMeasuredSpan extends CodexTokenRange {
  readonly minimum?: number;
  readonly byteMinimum?: number;
}

/** A match starting at `from` must cover half of the token positions its source designated (D56). */
function minimumRun(value: string, values: CodexCredentialValues, from = 0): number {
  const spans = values.measuredSpans?.get(value);
  if (spans === undefined) {
    const half = Math.ceil(value.length / 2);
    return from + half <= value.length ? half : Infinity;
  }
  let minimum = Infinity;
  for (const span of spans) {
    const { start, end } = span;
    const requiredEnd = Math.max(from, start) + (span.minimum ?? Math.ceil((end - start) / 2));
    if (requiredEnd <= end) minimum = Math.min(minimum, requiredEnd - from);
  }
  return minimum;
}

/**
 * The longest run at `text`'s start that repeats `value` from a point inside it and holds at least the rule (4)
 * minimum, whatever follows the run: it reaches `value`'s end, the text's end, or text that differs; 0 when none.
 */
function leadingRun(text: string, value: string, values: CodexCredentialValues): number {
  let longest = 0;
  for (let from = 1; from < value.length; from++) {
    const minimum = minimumRun(value, values, from);
    if (minimum > value.length - from) break;
    let run = 0;
    while (run < text.length && from + run < value.length && text[run] === value[from + run]) run++;
    if (run >= minimum) longest = Math.max(longest, run);
  }
  return longest;
}

interface Replacement {
  parent?: Replacement;
  emitted: boolean;
}

interface Unit<Owner> {
  readonly owner: Owner;
  readonly text: string;
  /**
   * False for text that only keeps the native view continuous: the public view skips it, it never leaves the queue,
   * and a replacement leaves through a published unit.
   */
  readonly published: boolean;
  mentions: number;
  replacement?: Replacement;
}

interface Match<Owner> {
  readonly value: string;
  readonly units: Unit<Owner>[];
  /**
   * A run a native value's start began inside a protected value, matching its suffix (rule (4)): masked once whole, or
   * with at least `minimum` of it when the run ends, at its view's end or where its text differs.
   */
  readonly suffix?: Readonly<{ minimum: number }>;
}

type View<Owner> = Match<Owner>[];

function root(replacement: Replacement): Replacement {
  let first = replacement;
  while (first.parent !== undefined) first = first.parent;
  while (replacement.parent !== undefined && replacement.parent !== first) {
    const next = replacement.parent;
    replacement.parent = first;
    replacement = next;
  }
  return first;
}

function replace<Owner>(units: readonly Unit<Owner>[]): void {
  let replacement: Replacement | undefined;
  for (const unit of units) {
    if (!unit.replacement) continue;
    const existing = root(unit.replacement);
    if (!replacement) replacement = existing;
    else if (replacement !== existing) {
      replacement.emitted ||= existing.emitted;
      existing.parent = replacement;
    }
  }
  replacement ??= { emitted: false };
  for (const unit of units) unit.replacement = replacement;
}

function resolve<Owner>(match: Match<Owner>, masked: boolean): void {
  if (masked) replace(match.units);
  for (const unit of match.units) unit.mentions--;
}

function scan<Owner>(view: View<Owner>, unit: Unit<Owner>, starts: readonly string[]): void {
  let position = 0;
  for (const match of view) {
    if (match.value[match.units.length] !== unit.text) {
      // A run begun inside a protected value is replaced from its minimum whatever follows it (rule (4)).
      resolve(match, match.suffix !== undefined && match.units.length >= match.suffix.minimum);
      continue;
    }
    match.units.push(unit);
    unit.mentions++;
    if (match.units.length === match.value.length) resolve(match, true);
    else view[position++] = match;
  }
  view.length = position;
  for (const value of starts) {
    if (value.length === 1) replace([unit]);
    else {
      unit.mentions++;
      view.push({ value, units: [unit] });
    }
  }
}

/** A view ends: a run open since a protected value's start is masked from its prefix minimum, one begun inside it from its own. */
function end<Owner>(view: View<Owner>, values: CodexCredentialValues): void {
  for (const match of view) {
    resolve(match, match.units.length >= (match.suffix === undefined ? minimumRun(match.value, values) : match.suffix.minimum));
  }
  view.length = 0;
}

type MatchRange = { start: number; end: number; continuation?: true };

function collectValueMatches(text: string, values: CodexCredentialValues, matches: MatchRange[], offset: number,
  kept?: (at: number, value: string, length: number) => boolean, fitted = false): void {
  for (const value of values) {
    if (!value) continue;
    for (let start = text.indexOf(value); start >= 0; start = text.indexOf(value, start + 1)) {
      if (!kept?.(start, value, value.length)) matches.push({ start: offset + start, end: offset + start + value.length });
    }
    if (fitted) continue;
    const minimum = minimumRun(value, values);
    if (minimum >= value.length) continue;
    const prefix = value.slice(0, minimum);
    for (let start = text.indexOf(prefix, Math.max(0, text.length - value.length + 1)); start >= 0;
      start = text.indexOf(prefix, start + 1)) {
      const remaining = text.slice(start);
      if (value.startsWith(remaining) && !kept?.(start, value, remaining.length)) matches.push({ start: offset + start, end: offset + text.length });
    }
  }
}

function renderValueMatches(text: string, matches: MatchRange[]): string {
  if (matches.length === 0) return text;
  matches.sort((left, right) => left.start - right.start);
  let shown = '';
  let from = 0;
  for (const { start, end, continuation } of matches) {
    if (start >= from) shown += text.slice(from, start) + (continuation ? '' : REDACTED);
    from = Math.max(from, end);
  }
  return shown + text.slice(from);
}

export interface CodexReplacementSpan {
  readonly start: number;
  readonly end: number;
}

export interface CodexValueProjection {
  readonly text: string;
  readonly replacements: readonly CodexReplacementSpan[];
}

export function codexLiteralProjection(text: string): CodexValueProjection {
  return { text, replacements: [] };
}

export const CODEX_HIDDEN_PROJECTION: CodexValueProjection = Object.freeze({
  text: REDACTED, replacements: Object.freeze([{ start: 0, end: REDACTED.length }]),
});

export function joinCodexProjections(parts: readonly CodexValueProjection[]): CodexValueProjection {
  let text = '';
  const replacements: CodexReplacementSpan[] = [];
  for (const part of parts) {
    for (const span of part.replacements) replacements.push({ start: text.length + span.start, end: text.length + span.end });
    text += part.text;
  }
  return { text, replacements };
}

/** Select whole settled units. Slicing a field never settles it again as a new whole value. */
export function sliceCodexProjection(value: CodexValueProjection, start: number, end: number): CodexValueProjection {
  const from = codexDisplayBoundary(value, start, 'right');
  const to = codexDisplayBoundary(value, end, 'left');
  if (from === 0 && to === value.text.length) return value;
  return { text: value.text.slice(from, to), replacements: value.replacements
    .filter((span) => span.start >= from && span.end <= to)
    .map((span) => ({ start: span.start - from, end: span.end - from })) };
}

function mergedMatches(input: MatchRange[]): MatchRange[] {
  const ranges: MatchRange[] = [];
  for (const range of input.sort((left, right) => left.start - right.start)) {
    const previous = ranges.at(-1);
    if (previous && range.start < previous.end) previous.end = Math.max(previous.end, range.end);
    else ranges.push({ ...range });
  }
  return ranges;
}

function valueProjection(raw: string, input: MatchRange[]): CodexValueProjection {
  const ranges = mergedMatches(input);
  let text = '';
  let from = 0;
  const replacements: CodexReplacementSpan[] = [];
  for (const range of ranges) {
    text += raw.slice(from, range.start);
    if (!range.continuation) {
      replacements.push({ start: text.length, end: text.length + REDACTED.length });
      text += REDACTED;
    }
    from = range.end;
  }
  return { text: text + raw.slice(from), replacements };
}

/**
 * Each retained native part and their ordered public field share one set of replacements. A part is a copy published
 * apart from its stream, a native value of its own: a run at its start equal to a protected value's suffix is replaced
 * too (rule (4)).
 */
export function projectCodexParts(parts: readonly string[], values: readonly string[]): readonly CodexValueProjection[] {
  const matches: MatchRange[] = [];
  let offset = 0;
  for (const text of parts) {
    collectValueMatches(text, values, matches, offset);
    for (const value of values) {
      const leading = value ? leadingRun(text, value, values) : 0;
      if (leading > 0) matches.push({ start: offset, end: offset + leading });
    }
    offset += text.length;
  }
  collectValueMatches(parts.join(''), values, matches, 0);
  const union = mergedMatches(matches);
  let start = 0;
  let cursor = 0;
  return parts.map((text) => {
    const end = start + text.length;
    const own: MatchRange[] = [];
    while (cursor < union.length && union[cursor]!.end <= start) cursor++;
    for (let index = cursor; index < union.length && union[index]!.start < end; index++) {
      const match = union[index]!;
      if (end === start) break;
      own.push({ start: Math.max(0, match.start - start), end: Math.min(end, match.end) - start,
        ...(match.start < start ? { continuation: true } : {}) });
    }
    start = end;
    return valueProjection(text, own);
  });
}

export function projectCodexValue(text: string, values: readonly string[], kept?: (at: number, value: string, length: number) => boolean,
  replacements: readonly CodexReplacementSpan[] = [], fitted = false): CodexValueProjection {
  const matches: MatchRange[] = replacements.map((span) => ({ ...span }));
  collectValueMatches(text, values, matches, 0, kept, fitted);
  return valueProjection(text, matches);
}

export function codexUtf8Prefix(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text;
  let end = 0;
  for (const character of text) {
    bytes -= Buffer.byteLength(character);
    if (bytes < 0) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/** A display boundary cannot split a surrogate pair or a replacement recorded at settlement. */
export function codexDisplayBoundary({ text, replacements }: CodexValueProjection, position: number, direction: 'left' | 'right'): number {
  const span = replacements.find(({ start, end }) => start < position && position < end);
  if (span) return direction === 'left' ? span.start : span.end;
  if (direction === 'left' && /[\uD800-\uDBFF]/u.test(text[position - 1] ?? '')) return position - 1;
  if (direction === 'right' && /[\uDC00-\uDFFF]/u.test(text[position] ?? '')) return position + 1;
  return position;
}

/** The same whole-match and ended-prefix rules for a complete native value. */
export function redactCodexValue(text: string, values: readonly string[], kept?: (at: number, value: string, length: number) => boolean,
  fitted = false): string {
  const matches: MatchRange[] = [];
  collectValueMatches(text, values, matches, 0, kept, fitted);
  return renderValueMatches(text, matches);
}

/** A native string ends before the next fragment, including any formatting added by the provider. */
export type CodexTextFragment = string | Readonly<{ literal: string }> | Readonly<{ jsonString: string }>;

function jsonStringOffsets(encoded: string, length: number): number[] {
  const offsets = [0];
  let next = 0;
  for (let index = 0; index < length; index++) {
    next += encoded[next] !== '\\' ? 1 : encoded[next + 1] === 'u' ? 6 : 2;
    offsets.push(next);
  }
  return offsets;
}

export function projectCodexComposition(parts: readonly CodexTextFragment[], values: readonly string[]): CodexValueProjection {
  let text = '';
  const matches: MatchRange[] = [];
  for (const part of parts) {
    if (typeof part === 'string') {
      collectValueMatches(part, values, matches, text.length);
      text += part;
    } else if ('literal' in part) {
      text += part.literal;
    } else {
      const encoded = JSON.stringify(part.jsonString).slice(1, -1);
      const nativeMatches: MatchRange[] = [];
      collectValueMatches(part.jsonString, values, nativeMatches, 0);
      if (nativeMatches.length > 0) {
        const offsets = jsonStringOffsets(encoded, part.jsonString.length);
        for (const { start, end } of nativeMatches) matches.push({ start: text.length + offsets[start]!, end: text.length + offsets[end]! });
      }
      text += encoded;
    }
  }
  collectValueMatches(text, values, matches, 0);
  return valueProjection(text, matches);
}

interface RawPosition { length: number; readonly digest: Hash }

const rawPosition = (): RawPosition => ({ length: 0, digest: createHash('sha256') });

function advance(position: RawPosition, text: string): void {
  position.length += text.length;
  position.digest.update(text, 'utf16le');
}

/** A restating copy can only add a replacement to the view it proves. */
function prove<Owner>(view: View<Owner> | undefined, position: RawPosition | undefined, copy: string): void {
  if (!view?.length || !position || copy.length <= position.length) return;
  const prefix = createHash('sha256').update(copy.slice(0, position.length), 'utf16le').digest('hex');
  if (prefix !== position.digest.copy().digest('hex')) return;
  for (const { value, units } of view) {
    if (copy.startsWith(value.slice(units.length), position.length)) replace(units);
  }
}

/** The union of the native-value and public-stream views, drained in native arrival order. */
export function createCodexStreamCredentials<Owner>(values: () => CodexCredentialValues, trackCopies = false) {
  const native = new Map<Owner, View<Owner>>();
  const nativePositions = new Map<Owner, RawPosition>();
  const publicView: View<Owner> = [];
  const publicPosition = trackCopies ? rawPosition() : undefined;
  let queue: Unit<Owner>[] = [];
  let head = 0;
  let known: CodexCredentialValues | undefined;
  let initial = new Map<string, string[]>();
  /** Each protected value's proper suffixes at least rule (4)'s minimum long, by first character, with that minimum. */
  let suffixes = new Map<string, { tail: string; minimum: number }[]>();
  /** The owners whose native value has begun: the next character of any other starts one. */
  const begun = new Set<Owner>();

  function appendTo(owner: Owner, text: string, field: View<Owner>, published: boolean): void {
    if (!text) return;
    const credentials = values();
    if (known !== credentials) {
      known = credentials;
      initial = new Map();
      suffixes = new Map();
      for (const value of credentials) {
        const first = value[0];
        if (first === undefined) continue;
        const starts = initial.get(first) ?? [];
        starts.push(value);
        initial.set(first, starts);
        for (let from = 1; from < value.length; from++) {
          const minimum = minimumRun(value, credentials, from);
          if (minimum > value.length - from) break;
          const tails = suffixes.get(value[from]!) ?? [];
          tails.push({ tail: value.slice(from), minimum });
          suffixes.set(value[from]!, tails);
        }
      }
    }
    const view = native.get(owner) ?? [];
    const starting = !begun.has(owner);
    begun.add(owner);
    if (view.length === 0 && field.length === 0 && !(starting && suffixes.has(text[0]!))
      && ![...initial.keys()].some((first) => text.includes(first))) {
      queue.push({ owner, text, published, mentions: 0 });
      return;
    }
    for (let index = 0; index < text.length; index++) {
      const unit: Unit<Owner> = { owner, text: text[index]!, published, mentions: 0 };
      const starts = initial.get(unit.text) ?? [];
      queue.push(unit);
      scan(view, unit, starts);
      // A native value's first character also begins every run that may lie inside a protected value (rule (4)).
      if (starting && index === 0) {
        for (const { tail, minimum } of suffixes.get(unit.text) ?? []) {
          if (tail.length === 1) replace([unit]);
          else {
            unit.mentions++;
            view.push({ value: tail, units: [unit], suffix: { minimum } });
          }
        }
      }
      // The public view reads what will be published, so text on either side of dropped bytes is read as joined.
      if (published) scan(field, unit, starts);
    }
    if (view.length > 0) native.set(owner, view);
    else native.delete(owner);
  }

  const finish = (owner: Owner) => {
    const view = native.get(owner);
    if (view) end(view, values());
    native.delete(owner);
    nativePositions.delete(owner);
    begun.delete(owner);
  };

  return {
    append(owner: Owner, text: string, published = true): void {
      if (publicPosition && text) {
        const position = nativePositions.get(owner) ?? rawPosition();
        advance(position, text);
        nativePositions.set(owner, position);
        advance(publicPosition, text);
      }
      appendTo(owner, text, publicView, published);
    },
    proveCopies(copies: readonly { owner: Owner | undefined; text: string }[]): void {
      for (const { owner, text } of copies) {
        if (owner !== undefined) prove(native.get(owner), nativePositions.get(owner), text);
      }
      if (publicView.length > 0) prove(publicView, publicPosition, copies.map(({ text }) => text).join(''));
    },
    finish,
    settle() {
      const current = values();
      for (const view of native.values()) end(view, current);
      native.clear();
      nativePositions.clear();
      begun.clear();
      end(publicView, current);
    },
    drain(): (CodexValueProjection & { owner: Owner })[] {
      const output: { owner: Owner; text: string; replacements: CodexReplacementSpan[] }[] = [];
      for (; head < queue.length && queue[head]!.mentions === 0; head++) {
        const { owner, text, replacement, published } = queue[head]!;
        const group = replacement === undefined ? undefined : root(replacement);
        if (!published || group?.emitted) continue;
        if (group) group.emitted = true;
        const chunk = group ? REDACTED : text;
        const last = output.at(-1);
        if (last?.owner === owner) {
          if (group) last.replacements.push({ start: last.text.length, end: last.text.length + REDACTED.length });
          last.text += chunk;
        } else output.push({ owner, text: chunk, replacements: group ? [...CODEX_HIDDEN_PROJECTION.replacements] : [] });
      }
      if (head === queue.length || (head >= 1024 && head * 2 >= queue.length)) {
        queue = queue.slice(head);
        head = 0;
      }
      return output;
    },
  };
}

