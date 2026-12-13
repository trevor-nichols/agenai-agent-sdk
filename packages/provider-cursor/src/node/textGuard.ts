// ------------------------------------------------------------------------------------------------
//                 textGuard.ts - Union of native-value and public-stream redaction views
// ------------------------------------------------------------------------------------------------

import { createHash, type Hash } from 'node:crypto';
import { cursorCredentialPlaceholder } from './credentials.js';
import type { CursorSchemeToken } from './credentialValues.js';

// An empty range list protects a spelling only when it appears whole.
type CredentialSet = { readonly secrets: readonly string[]; readonly tokens?: ReadonlyMap<string, readonly CursorSchemeToken[]> };
type Credentials = () => CredentialSet;
type Replacement = { parent?: Replacement; emitted?: true };
type Mark = { from: number; to: number; replacement: Replacement };
export type CursorTextSpan<Owner> = { text: string; owner: Owner; marks: Mark[] };
type Range = { from: number; to: number };

function root(mark: Replacement): Replacement {
  if (mark.parent) mark.parent = root(mark.parent);
  return mark.parent ?? mark;
}

function overlap(a: Range, b: Range) { return a.from < b.to && b.from < a.to; }

function markSpan<Owner>(span: CursorTextSpan<Owner>, mark: Mark) {
  const older = span.marks.filter((range) => overlap(range, mark));
  for (const range of older) {
    const previous = root(range.replacement);
    const next = root(mark.replacement);
    if (previous !== next) {
      if (previous.emitted) next.emitted = true;
      previous.parent = next;
    }
  }
  span.marks.push(mark);
}

function slice<Owner>(span: CursorTextSpan<Owner>, from: number, to: number): CursorTextSpan<Owner> {
  return { text: span.text.slice(from, to), owner: span.owner, marks: span.marks.flatMap((mark) => {
    const left = Math.max(mark.from, from);
    const right = Math.min(mark.to, to);
    return left < right ? [{ from: left - from, to: right - from, replacement: mark.replacement }] : [];
  }) };
}

function union(ranges: Range[]) {
  ranges.sort((left, right) => left.from - right.from || left.to - right.to);
  const result: Range[] = [];
  for (const range of ranges) {
    const previous = result.at(-1);
    if (previous && overlap(previous, range)) previous.to = Math.max(previous.to, range.to);
    else result.push({ ...range });
  }
  return result;
}

// D56 rule (4), at each offset where a native value that may continue a cut value starts: a run
// there equal to a protected value's suffix of at least half the value is replaced, and so is a
// middle run, one that starts inside the value and is cut before the value ends, by the view's end
// or by whatever text follows it, of at least half the value. A scheme value's run counts only the
// token characters it covers, so a run inside the scheme word alone is ordinary. While the view's
// text could still continue the value, the run is held.
function inspect(text: string, credentials: CredentialSet, end: boolean, starts: readonly number[] = []) {
  const masked: Range[] = [];
  let ready = text.length;
  for (const secret of credentials.secrets) {
    const thresholds = (credentials.tokens?.get(secret) ?? [{ at: 0, count: secret.length }])
      .map(({ at, count }) => ({ from: at, to: at + count, half: Math.ceil(count / 2) }));
    const lastStart = Math.max(0, ...thresholds.map(({ to, half }) => to - half));
    const coversHalf = (from: number, to: number) => thresholds.some((range) =>
      Math.min(to, range.to) - Math.max(from, range.from) >= range.half);
    for (const at of starts) {
      const run = text.slice(at);
      if (!run) continue;
      for (let start = 1; start <= lastStart; start++) {
        if (run[0] !== secret[start]) continue;
        const length = secret.length - start;
        let common = 1;
        while (common < Math.min(run.length, length) && run[common] === secret[start + common]) common++;
        if (common === length) masked.push({ from: at, to: at + length });
        else if (common === run.length && !end) ready = Math.min(ready, at);
        else if (coversHalf(start, start + common)) masked.push({ from: at, to: at + common });
      }
    }
    // Keep overlaps. A shorter whole value can start within a longer value.
    for (let at = text.indexOf(secret); at >= 0; at = text.indexOf(secret, at + 1)) {
      masked.push({ from: at, to: at + secret.length });
    }
    // Only a run that reaches this view's end is pending. A divergent
    // run elsewhere is ordinary, regardless of how much of it matched.
    const first = Math.max(0, text.length - secret.length + 1);
    for (let from = first; from < text.length; from++) {
      if (!secret.startsWith(text.slice(from))) continue;
      if (!end) ready = Math.min(ready, from);
      else if (coversHalf(0, text.length - from)) masked.push({ from, to: text.length });
    }
  }
  if (!end && /[\uD800-\uDBFF]$/u.test(text)) ready = Math.min(ready, text.length - 1);
  const ranges = union(masked);
  for (const range of ranges) if (range.from < ready && range.to > ready) ready = range.from;
  return { ready, ranges };
}

// A native view applies rule (4) at its start and at each appended text marked as a value's start
// within it (a piece Cursor publishes apart from its channel's stream, which still continues the
// view, so a protected value across the boundary stays whole).
export function createCursorTextView<Owner>(credentials: Credentials, native = false) {
  let pending: CursorTextSpan<Owner>[] = [];
  let ready: CursorTextSpan<Owner>[] = [];
  let readyLength = 0;
  let entered = 0;
  let resolved = 0;
  let resolvedPrefix: Hash | undefined;
  let inspected: CredentialSet | undefined;
  let dirty = false;
  let starts: number[] = native ? [0] : [];

  function append(text: string, owner: Owner, marks: Mark[] = [], start = false) {
    if (!text) return;
    if (start && native && starts.at(-1) !== entered) starts.push(entered);
    pending.push({ text, owner, marks });
    entered += text.length;
    dirty = true;
  }

  function copyMasks(ranges: Array<Range & { replacement?: Replacement }>) {
    const groups = ranges.map((range) => ({ ...range, replacement: range.replacement ?? {} }));
    let offset = 0;
    let start = 0;
    for (const span of pending) {
      const end = offset + span.text.length;
      while (start < groups.length && groups[start]!.to <= offset) start++;
      for (let at = start; at < groups.length; at++) {
        const range = groups[at]!;
        if (range.from >= end) break;
        markSpan(span, { from: Math.max(0, range.from - offset), to: Math.min(end, range.to) - offset, replacement: range.replacement });
      }
      offset = end;
    }
  }

  function advance(end: boolean) {
    const values = credentials();
    if (!pending.length || (!dirty && inspected === values && !end)) return;
    dirty = false;
    inspected = values;
    const text = pending.map((span) => span.text).join('');
    const scan = inspect(text, values, end, starts.map((at) => at - resolved));
    copyMasks(scan.ranges.filter(({ to }) => to <= scan.ready));
    if (scan.ready) {
      resolvedPrefix ??= createHash('sha256');
      resolvedPrefix.update(text.slice(0, scan.ready), 'utf16le');
    }
    let left = scan.ready;
    let consumed = 0;
    while (left > 0) {
      const span = pending[consumed]!;
      if (left < span.text.length) {
        ready.push(slice(span, 0, left));
        pending[consumed] = slice(span, left, span.text.length);
        break;
      }
      ready.push(span);
      consumed++;
      left -= span.text.length;
    }
    pending = pending.slice(consumed);
    resolved += scan.ready;
    readyLength += scan.ready;
    starts = starts.filter((at) => at >= resolved);
  }

  function take(length = Infinity, end = false) {
    advance(end);
    const consumed = Math.min(length, readyLength);
    let left = consumed;
    let count = 0;
    const parts: CursorTextSpan<Owner>[] = [];
    while (left > 0) {
      const span = ready[count]!;
      if (left < span.text.length) {
        parts.push(slice(span, 0, left));
        ready[count] = slice(span, left, span.text.length);
        break;
      }
      parts.push(span);
      count++;
      left -= span.text.length;
    }
    ready = ready.slice(count);
    readyLength -= consumed;
    return { consumed, parts };
  }

  function addEvidence(text: string, { offsets = [{ own: 0, joined: 0, length: entered }] }: {
    offsets?: readonly { own: number; joined: number; length: number }[];
  } = {}) {
    const values = credentials();
    if (!pending.length || !values.secrets.length) return;
    const ranges = inspect(text, values, false).ranges.map((range) => ({ ...range, replacement: {} }));
    if (!ranges.length) return;
    // An evidence copy can confirm a whole value only in the matching
    // prefix of this view. Joined Task snapshots supply the mapped ranges.
    const aligned: string[] = [];
    let length = 0;
    for (const { own, joined, length: size } of offsets) {
      if (own !== length) break;
      const part = text.slice(joined, joined + size);
      aligned.push(part);
      length += part.length;
    }
    if (length < entered) return;
    const copy = aligned.join('');
    const held = pending.map(({ text }) => text).join('');
    if (held !== copy.slice(resolved, entered)) return;
    if (resolvedPrefix && !resolvedPrefix.copy().digest().equals(createHash('sha256').update(copy.slice(0, resolved), 'utf16le').digest())) return;
    const masks: Array<Range & { replacement: Replacement }> = [];
    for (const offset of offsets) {
      const from = Math.max(offset.own, resolved);
      const to = Math.min(offset.own + offset.length, entered);
      if (from >= to) continue;
      const at = offset.joined + from - offset.own;
      for (const range of ranges) {
        const left = Math.max(at, range.from);
        const right = Math.min(at + to - from, range.to);
        if (left < right) masks.push({ from: from - resolved + left - at, to: from - resolved + right - at, replacement: range.replacement });
      }
    }
    copyMasks(masks.sort((left, right) => left.from - right.from));
  }

  return { append, take, addEvidence };
}

export function projectCursorSpan<Owner>(span: CursorTextSpan<Owner>): CursorPublishedText {
  const { text, marks } = span;
  const spans: CursorPublishedSpan[] = [];
  let result = '';
  let at = 0;
  for (const mark of marks.sort((left, right) => left.from - right.from)) {
    if (mark.to <= at) continue;
    const replacement = root(mark.replacement);
    if (mark.from > at) result += text.slice(at, mark.from);
    if (!replacement.emitted) {
      spans.push({ kind: 'mask', from: result.length, to: result.length + cursorCredentialPlaceholder.length });
      result += cursorCredentialPlaceholder;
      replacement.emitted = true;
    }
    at = mark.to;
  }
  return cursorPublishedText(result + text.slice(at), spans);
}

export type CursorFieldBounds = { limit?: number; byteLimit?: number; trim?: boolean };

const published = Symbol('Cursor published text');
type CursorPublishedSpan = Range & { readonly kind: 'mask' | 'projection' };
export type CursorPublishedText = {
  readonly [published]: true;
  readonly text: string;
  readonly spans: readonly CursorPublishedSpan[];
};

export function isCursorPublishedText(value: unknown): value is CursorPublishedText {
  return value !== null && typeof value === 'object' && published in value;
}

export function cursorPublishedText(text: string, spans: readonly CursorPublishedSpan[] = []): CursorPublishedText {
  return { [published]: true, text, spans };
}

export function cursorPolicyProjection(text: CursorPublishedText) {
  return cursorPublishedText(text.text, [...text.spans, { kind: 'projection', from: 0, to: text.text.length }]);
}

export function joinCursorText(parts: readonly CursorPublishedText[], separator = '') {
  let text = '';
  const spans: CursorPublishedSpan[] = [];
  for (const [index, part] of parts.entries()) {
    if (index) text += separator;
    for (const span of part.spans) spans.push({ ...span, from: span.from + text.length, to: span.to + text.length });
    text += part.text;
  }
  return cursorPublishedText(text, spans);
}

export function sliceCursorText(value: CursorPublishedText, start: number, end = value.text.length) {
  if (start === 0 && end === value.text.length) return value;
  return cursorPublishedText(value.text.slice(start, end), value.spans.flatMap((span) => {
    const from = Math.max(span.from, start);
    const to = Math.min(span.to, end);
    return from < to ? [{ ...span, from: from - start, to: to - start }] : [];
  }));
}

function boundedEnd(text: string, limit: number, byteLimit: number) {
  let end = Math.min(text.length, limit);
  if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1] ?? '') &&
    /[\uDC00-\uDFFF]/u.test(text[end] ?? '')) end--;
  if (byteLimit === Infinity) return end;
  const bounded = text.slice(0, end);
  if (Buffer.byteLength(bounded) <= byteLimit) return end;
  const bytes = Buffer.from(bounded);
  let at = byteLimit;
  while ((bytes[at]! & 0xc0) === 0x80) at--;
  return bytes.subarray(0, at).toString('utf8').length;
}

export function fitCursorText(value: CursorPublishedText, { limit = Infinity, byteLimit = Infinity, trim = false }: CursorFieldBounds = {}) {
  const canonical = trim
    ? sliceCursorText(value, value.text.length - value.text.trimStart().length, value.text.trimEnd().length)
    : value;
  const { text, spans } = canonical;
  const bound = boundedEnd(text, Math.max(0, limit), Math.max(0, byteLimit));
  // Both masks and policy projections are units. A projection can contain masks.
  const stop = spans.length
    ? union(spans.map(({ from, to }) => ({ from, to }))).reduce((end, span) => span.from < bound && bound < span.to ? span.from : end, bound)
    : bound;
  const prefix = text.slice(0, stop);
  return sliceCursorText(canonical, 0, trim ? prefix.trimEnd().length : stop);
}

function maskedText(text: string, ranges: Range[]) {
  return projectCursorSpan({ text, owner: undefined, marks: union(ranges).map((range) => ({ ...range, replacement: {} })) });
}

export function settleCursorFields(credentials: CredentialSet, values: readonly string[], separator = ''): CursorPublishedText {
  const value = values.join(separator);
  if (!credentials.secrets.length) return cursorPublishedText(value);
  const native = inspect(value, credentials, true).ranges;
  let offset = 0;
  for (const part of values) {
    for (const { from, to } of inspect(part, credentials, true, [0]).ranges) native.push({ from: offset + from, to: offset + to });
    offset += part.length + separator.length;
  }
  return maskedText(value, native);
}

export function settleCursorRange(credentials: CredentialSet, raw: string, from: number, to: number, retainPartialMask = false) {
  // Determine masks in the original native field before dropping any context.
  const masks = union([...inspect(raw, credentials, true).ranges, ...inspect(raw, credentials, true, [0]).ranges]);
  if (!retainPartialMask && masks.some((mask) => (mask.from < from && from < mask.to) || (mask.from < to && to < mask.to))) return undefined;
  return maskedText(raw.slice(from, to), masks.filter((mask) => mask.to > from && mask.from < to)
    .map((mask) => ({ from: Math.max(mask.from, from) - from, to: Math.min(mask.to, to) - from })));
}

function unmaskedCursorMatches(credentials: CredentialSet, value: CursorPublishedText, settle: boolean): Range[] {
  if (!credentials.secrets.length) return [];
  const masks = value.spans.filter((span) => span.kind === 'mask').sort((a, b) => a.from - b.from);
  const ranges: Range[] = [];
  let offset = 0;
  for (const mask of [...masks, { from: value.text.length, to: value.text.length }]) {
    const end = settle && mask.from === value.text.length;
    const start = settle && offset === 0;
    for (const range of inspect(value.text.slice(offset, mask.from), credentials, end, start ? [0] : []).ranges) {
      ranges.push({ from: offset + range.from, to: offset + range.to });
    }
    offset = mask.to;
  }
  return ranges;
}

export function cursorPublishedCredentialMatch(credentials: CredentialSet, value: CursorPublishedText, settle: boolean) {
  return unmaskedCursorMatches(credentials, value, settle).length > 0;
}

export function recheckCursorText(credentials: CredentialSet, value: CursorPublishedText): CursorPublishedText {
  const ranges = unmaskedCursorMatches(credentials, value, false);
  if (!ranges.length) return value;
  const replacements = union(ranges);
  function publishedOffset(position: number, end: boolean) {
    let shift = 0;
    for (const { from, to } of replacements) {
      if (position <= from) break;
      if (position < to) return from + shift + (end ? cursorCredentialPlaceholder.length : 0);
      shift += cursorCredentialPlaceholder.length - (to - from);
    }
    return position + shift;
  }
  const spans = value.spans.map((span) => ({
    ...span, from: publishedOffset(span.from, false), to: publishedOffset(span.to, true),
  }));
  const next = maskedText(value.text, replacements);
  return cursorPublishedText(next.text, [...spans, ...next.spans]);
}

export type CursorTextView<Owner> = ReturnType<typeof createCursorTextView<Owner>>;
