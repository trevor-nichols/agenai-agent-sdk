// ------------------------------------------------------------------------------------------------
//                credentialStream.ts - Streamed OpenCode text replaced by D56's two views
// ------------------------------------------------------------------------------------------------

import { createHash, type Hash } from 'node:crypto';

import { openCodeBridgedMatches } from './credentialBridge.js';
import type { OpenCodeTokenRange } from './credentialNames.js';
import type { OpenCodeFittedText } from './fittedText.js';

export const OPENCODE_CREDENTIAL_PLACEHOLDER = '[REDACTED]';

/** Published native text a stream keeps at the least, to continue a value learned after its beginning was published. */
const PUBLISHED_KEPT = 1_024;

/**
 * A protected value's token range, recorded by the path that learned it under the scheme grammar
 * (`credentialSet.ts`, from its entry's split): only the token characters a run covers count toward half its token.
 * Whether a value is a scheme value is decided where it is learned, never from its shape.
 * An empty list means this spelling is protected only when it matches whole.
 */
export type OpenCodeSchemeOf = (value: string) => number | readonly OpenCodeTokenRange[] | undefined;
/** A value no scheme path recorded is opaque: a run is judged against its whole length, even one that reads `word token`. */
export const openCodeUnnamedScheme: OpenCodeSchemeOf = () => undefined;

type Range = readonly [start: number, end: number];

/**
 * Text as the settlement rule published it, with where each placeholder it put there lies (`spans`, in the text's own positions). A
 * bound cuts it only between units, a placeholder being one; a placeholder's literal text written by OpenCode is ordinary.
 */
export type OpenCodeSettledText = Readonly<{ text: string; spans: readonly Range[] }>;

/** Settled texts one after another, as one. */
export function joinOpenCodeSettled(parts: readonly OpenCodeSettledText[]): OpenCodeSettledText {
  let text = '';
  const spans: Range[] = [];
  for (const part of parts) {
    spans.push(...part.spans.map(([start, end]): Range => [start + text.length, end + text.length]));
    text += part.text;
  }
  return { text, spans };
}

/** Text no replacement touched (the provider's own words). */
export const openCodeUnsettled = (text: string): OpenCodeSettledText => ({ text, spans: [] });

/** A mirrored value's place on its stream, and what the stream published of it so far. */
interface Mark {
  readonly start: number;
  readonly end: number;
  published: OpenCodeSettledText;
  done: boolean;
}

/**
 * One public stream of OpenCode's text (an item's content, a tool's stream of one kind, a process pipe), fed one native
 * value after another. Positions count the stream's native text from its start. It keeps what is not yet published
 * (`pending`, from `from`), the published native text before it (`published`, never shown again), where the current
 * native value began, the replacements that reach beyond what was published, and where each mirrored value lies.
 * `dropped` digests the published text no longer kept, so a later copy's text before a position can still be compared.
 * `withheld` is native text matched like any other whose units are never published (a byte bound's cut).
 */
export interface OpenCodeHeldStream {
  pending: string;
  from: number;
  published: string;
  value: number;
  replaced: Range[];
  withheld: Range[];
  marks: Map<string, Mark>;
  readonly dropped: Hash;
}

/** A field mirroring a stream's text: derived from what it published, or its whole native value settled as the stream would publish it. */
export type OpenCodeMirror = Readonly<{ published: OpenCodeSettledText }> | Readonly<{ render: (last: string) => OpenCodeSettledText }>;

export function createOpenCodeHeldStream(): OpenCodeHeldStream {
  return { pending: '', from: 0, published: '', value: 0, replaced: [], withheld: [], marks: new Map(), dropped: createHash('sha256') };
}

/** Each claim measures its own token span. For an opaque claim, the span covers the whole spelling. */
function tokenRanges(value: string, scheme: OpenCodeSchemeOf): readonly OpenCodeTokenRange[] {
  const ranges = scheme(value);
  return typeof ranges === 'number' || ranges === undefined ? [[ranges ?? 0, value.length]] : ranges;
}

/**
 * How many of a protected value's leading characters reach half of it: of its token alone, for a scheme value, whether
 * or not that token is protected on its own (in the union of both views, each protected value's own rule applies).
 */
export function openCodeCredentialHalf(value: string, scheme: OpenCodeSchemeOf = openCodeUnnamedScheme): number {
  let first = value.length;
  for (const [start, end] of tokenRanges(value, scheme)) first = Math.min(first, start + Math.ceil((end - start) / 2));
  return first;
}

/**
 * D56 rule (4): OpenCode continues a cut response in a new assistant message (its session runner's output-limit and
 * interrupted-response continuations), so a native value that begins with a protected value's last characters, from
 * half of it on, has them replaced. For `text` from a value's start: each such suffix it begins with, and each run
 * from inside a protected value that `text` then leaves, at least half of it, whatever follows (review 44 B); whether
 * one may still become a suffix, and (`cut`) its whole length when all of it is a run that starts inside a protected
 * value and stops before that value ends, at least half of it: a native value ending there has it replaced, just as a
 * suffix (review 43 B).
 */
function startingSuffixes(values: readonly string[], text: string, scheme: OpenCodeSchemeOf):
  Readonly<{ lengths: readonly number[]; pending: boolean; cut: number }> {
  const lengths: number[] = [];
  let [pending, cut] = [false, 0];
  for (const value of values) {
    for (const [start, end] of tokenRanges(value, scheme)) {
      const half = Math.ceil((end - start) / 2);
      const token = (at: number, length: number) => Math.max(0, Math.min(at + length, end) - Math.max(at, start));
      for (let at = 1; end - at >= half; at += 1) {
        if (text.charCodeAt(0) !== value.charCodeAt(at)) continue;
        const rest = value.length - at;
        let common = 1;
        while (common < rest && common < text.length && text.charCodeAt(common) === value.charCodeAt(at + common)) common += 1;
        if (common === rest) lengths.push(rest);
        else if (common === text.length) {
          pending = true;
          if (token(at, common) >= half) cut = Math.max(cut, common);
        } else if (token(at, common) >= half) lengths.push(common);
      }
    }
  }
  return { lengths, pending, cut };
}

/** Replacements in order, those that share characters as one: each becomes one placeholder, and touching ones stay two. */
function merged(ranges: readonly Range[]): Range[] {
  const groups: [number, number][] = [];
  for (const [start, end] of [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1])) {
    const last = groups.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else groups.push([start, end]);
  }
  return groups;
}

/**
 * The settlement rule (formal statement), over two views of the same native text: each native value on its own, ending where it ends,
 * and each public stream's concatenation, ending when the stream settles. In each view a whole protected value is
 * replaced; a run matching a value's beginning that diverges is ordinary, whatever its length; and a run still pending
 * when the view's text ends is replaced from half of the value on (half its token, for a scheme value). Each native
 * value's start is also held until rule (4) resolves it. The stream
 * publishes its native text with the union of both views' replacements, those sharing characters as one placeholder,
 * holds text until both views have resolved it, and matches native text only, so a placeholder never interrupts a run.
 */
export function createOpenCodeCredentialStreams(input: {
  readonly values: () => Iterable<string>;
  /** Each piece as the guard publishes it: fitted text, its placeholders' spans with it (`fittedText.ts`). */
  readonly publish: (settled: OpenCodeSettledText) => OpenCodeFittedText;
  readonly scheme?: OpenCodeSchemeOf;
}) {
  const scheme = input.scheme ?? openCodeUnnamedScheme;
  const half = (value: string) => openCodeCredentialHalf(value, scheme);
  const end = (stream: OpenCodeHeldStream) => stream.from + stream.pending.length;
  /** The native text matched: what was published (kept to continue a value learned later) and what is pending. */
  const known = (stream: OpenCodeHeldStream) => ({ text: stream.published + stream.pending, offset: stream.from - stream.published.length });
  const add = (stream: OpenCodeHeldStream, start: number, stop: number) => {
    const range: Range = [Math.max(start, stream.from), stop];
    if (range[0] < range[1] && !stream.replaced.some(([from, to]) => from === range[0] && to === range[1])) stream.replaced.push(range);
  };

  /** The published view across what a byte bound left out (`credentialBridge.ts`). */
  const bridged = (values: readonly string[], stream: OpenCodeHeldStream) =>
    openCodeBridgedMatches({ values, withheld: stream.withheld, ...known(stream), stop: end(stream), half });

  function occurrences(values: readonly string[], stream: OpenCodeHeldStream): void {
    const { text, offset } = known(stream);
    for (const value of values) {
      for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) add(stream, offset + at, offset + at + value.length);
    }
    if (stream.withheld.length > 0) for (const [start, stop] of bridged(values, stream).occurrences) add(stream, start, stop);
  }

  /** Runs from `since` on that match a value's beginning up to the text's end, each with whether it reaches half of one. */
  function runs(values: readonly string[], stream: OpenCodeHeldStream, since: number): Map<number, boolean> {
    const found = new Map<number, boolean>();
    const { text, offset } = known(stream);
    const stop = end(stream);
    for (const value of values) {
      for (let start = Math.max(since, offset, stop - value.length + 1); start < stop; start += 1) {
        const at = start - offset;
        if (text.charCodeAt(at) !== value.charCodeAt(0) || !value.startsWith(text.slice(at))) continue;
        found.set(start, found.get(start) === true || stop - start >= half(value));
      }
    }
    if (stream.withheld.length === 0) return found;
    for (const [start, reaches] of bridged(values, stream).pending) if (start >= since) found.set(start, found.get(start) === true || reaches);
    return found;
  }

  /**
   * `start` to `stop` as published: native text and one placeholder per replacement. `continuing` text follows what the
   * stream published, so a replacement that began before `start` gets no second placeholder.
   */
  function render(stream: OpenCodeHeldStream, start: number, stop: number, continuing: boolean): OpenCodeSettledText {
    /** The native text from `from` to `to` that is published: withheld text is matched, never shown. */
    const text = (from: number, to: number) => {
      let shown = '';
      let at = from;
      for (const [left, right] of stream.withheld) {
        if (right <= at || left >= to) continue;
        if (left > at) shown += stream.pending.slice(at - stream.from, left - stream.from);
        at = Math.max(at, right);
      }
      return at < to ? shown + stream.pending.slice(at - stream.from, to - stream.from) : shown;
    };
    const covered = (from: number, to: number) => stream.withheld.some(([left, right]) => left <= from && right >= to);
    let shown = '';
    const spans: Range[] = [];
    let at = start;
    for (const [from, to] of merged(stream.replaced)) {
      if (to <= start || from >= stop) continue;
      if (from > at) shown += text(at, from);
      if (!(continuing && from < start) && !covered(Math.max(from, start), Math.min(to, stop))) {
        spans.push([shown.length, shown.length + OPENCODE_CREDENTIAL_PLACEHOLDER.length]);
        shown += OPENCODE_CREDENTIAL_PLACEHOLDER;
      }
      at = Math.max(at, Math.min(to, stop));
    }
    return { text: at < stop ? shown + text(at, stop) : shown, spans };
  }

  /** Rule (4) on the current value's start while it is unpublished: suffixes it begins with replaced; whether one may follow. */
  function starting(values: readonly string[], stream: OpenCodeHeldStream): boolean {
    if (stream.value < stream.from) return false;
    const { lengths, pending } = startingSuffixes(values, stream.pending.slice(stream.value - stream.from), scheme);
    for (const length of lengths) add(stream, stream.value, stream.value + length);
    return pending;
  }

  /** Publishes up to the first position a view has not resolved, or everything once the stream settled. */
  function publish(values: readonly string[], stream: OpenCodeHeldStream, settled = false): OpenCodeFittedText {
    const pending = settled ? [] : [...runs(values, stream, -Infinity).keys(), ...(starting(values, stream) ? [stream.value] : [])];
    const upTo = Math.max(stream.from, pending.length ? Math.min(...pending) : end(stream));
    if (upTo === stream.from) return input.publish(openCodeUnsettled(''));
    for (const mark of stream.marks.values()) {
      const [start, stop] = [Math.max(mark.start, stream.from), Math.min(mark.end, upTo)];
      if (!mark.done && start < stop) mark.published = joinOpenCodeSettled([mark.published, render(stream, start, stop, start > mark.start)]);
      mark.done ||= mark.end <= upTo;
    }
    const rendered = render(stream, stream.from, upTo, true);
    const shown = input.publish(rendered);
    const kept = Math.max(PUBLISHED_KEPT, ...values.map((value) => value.length - 1));
    const published = stream.published + stream.pending.slice(0, upTo - stream.from);
    if (published.length > kept) stream.dropped.update(published.slice(0, published.length - kept), 'utf16le');
    stream.published = published.slice(-kept);
    stream.pending = stream.pending.slice(upTo - stream.from);
    stream.from = upTo;
    stream.replaced = stream.replaced.filter(([, to]) => to > upTo);
    stream.withheld = stream.withheld.filter(([, to]) => to > upTo);
    return shown;
  }

  /** The current native value continues with `text`. */
  function append(values: readonly string[], stream: OpenCodeHeldStream, text: string): void {
    stream.pending += text;
    occurrences(values, stream);
    starting(values, stream);
  }

  /**
   * The current native value ended: its own view replaces the runs it leaves pending from half a value on, and rule (4)
   * the run it began with inside a protected value, cut before that value's end, from half of it on.
   */
  function closeValue(values: readonly string[], stream: OpenCodeHeldStream): void {
    for (const [start, reaches] of runs(values, stream, stream.value)) if (reaches) add(stream, start, end(stream));
    if (stream.value >= stream.from) {
      const { cut } = startingSuffixes(values, stream.pending.slice(stream.value - stream.from), scheme);
      if (cut > 0) add(stream, stream.value, stream.value + cut);
    }
    stream.value = end(stream);
  }

  /** Whether `later` holds the stream's text before `start` at the same positions, then all of `value` from `start`. */
  function copies(stream: OpenCodeHeldStream, later: string, start: number, value: string): boolean {
    const { text, offset } = known(stream);
    return later.startsWith(value, start) && later.slice(offset, start) === text.slice(0, start - offset)
      && createHash('sha256').update(later.slice(0, offset), 'utf16le').digest('hex') === stream.dropped.copy().digest('hex');
  }

  /**
   * The stream settled: its own view replaces the runs it leaves pending from half a value on. `later` is OpenCode's text
   * for the same item in another field (a rewritten ended text): it may add a replacement, a pending run it proves a
   * value's start by holding the stream's text up to the run and then that value, and never releases one.
   */
  function closeStream(values: readonly string[], stream: OpenCodeHeldStream, later = ''): void {
    closeValue(values, stream);
    const { text, offset } = known(stream);
    for (const [start, reaches] of runs(values, stream, -Infinity)) {
      const run = text.slice(start - offset);
      if (reaches || values.some((value) => value.startsWith(run) && tokenRanges(value, scheme).length > 0
        && copies(stream, later, start, value))) add(stream, start, end(stream));
    }
  }

  const current = () => [...input.values()];

  return Object.freeze({
    /** The stream's current native value continues with `text`: what both views have resolved, published. */
    hold(stream: OpenCodeHeldStream, text: string): OpenCodeFittedText {
      const values = current();
      append(values, stream, text);
      return publish(values, stream);
    },
    /**
     * The current native value continues with `text`, which a byte bound leaves out: matched with the rest, so a run
     * across it resolves as in OpenCode's whole value, and none of its units published. A replacement reaching published
     * text keeps its placeholder.
     */
    withhold(stream: OpenCodeHeldStream, text: string): OpenCodeFittedText {
      const values = current();
      const start = end(stream);
      append(values, stream, text);
      const last = stream.withheld.at(-1);
      if (last && last[1] === start) stream.withheld[stream.withheld.length - 1] = [last[0], end(stream)];
      else if (text) stream.withheld.push([start, end(stream)]);
      return publish(values, stream);
    },
    /** The stream's current native value ended (a part, one result part, a preview field): what that resolves, published. */
    settle(stream: OpenCodeHeldStream): OpenCodeFittedText {
      const values = current();
      closeValue(values, stream);
      return publish(values, stream);
    },
    /** The stream settled (its item ended, or was cut or torn down): everything it holds, published. */
    end(stream: OpenCodeHeldStream, later = ''): OpenCodeFittedText {
      const values = current();
      closeStream(values, stream, later);
      return publish(values, stream, true);
    },
    /** One whole native value on the stream; a `mirrored` one is remembered for the derived fields that show it. */
    value(stream: OpenCodeHeldStream, text: string, mirrored = false): OpenCodeFittedText {
      const values = current();
      const start = end(stream);
      append(values, stream, text);
      closeValue(values, stream);
      if (mirrored) stream.marks.set(text, { start, end: start + text.length, published: openCodeUnsettled(''), done: false });
      return publish(values, stream);
    },
    /**
     * What a field mirroring the last of `texts` shows. Once the stream published it (or began to), what it published,
     * any held rest as it would publish it were it to settle: a derived field. Until then, a native field settled as the
     * stream would publish it: `render` takes the last text whole, the others before it on the stream or not yet on it,
     * each its next value, and the stream then settled.
     */
    mirror(stream: OpenCodeHeldStream, texts: readonly string[]): OpenCodeMirror {
      const values = current();
      const mark = stream.marks.get(texts.at(-1) ?? '');
      if (mark?.done) return { published: mark.published };
      if (mark) {
        const copy: OpenCodeHeldStream = { ...stream, replaced: [...stream.replaced], marks: new Map() };
        closeStream(values, copy);
        const start = Math.max(mark.start, copy.from);
        return { published: joinOpenCodeSettled([mark.published, render(copy, start, mark.end, start > mark.start)]) };
      }
      const preceding = texts.slice(0, -1).filter((text) => !stream.marks.has(text));
      return {
        render(last: string): OpenCodeSettledText {
          const copy: OpenCodeHeldStream = { ...stream, replaced: [...stream.replaced], marks: new Map() };
          let start = end(copy);
          for (const text of [...preceding, last]) {
            start = end(copy);
            append(values, copy, text);
            closeValue(values, copy);
          }
          closeStream(values, copy);
          const from = Math.max(start, copy.from);
          return render(copy, from, start + last.length, from > start);
        },
      };
    },
  });
}

/**
 * One native value published as a field (a title, a summary, a request's text, a label, evidence): the settlement rule's view of that
 * value alone, the union of its whole credentials and, `settled` at its end, the run still pending there from half a
 * credential on, and (`starts`, at its value's start) a protected value's last characters it begins with, from half of it
 * on (rule (4)). A piece of a stream's published text is neither, its ends not its value's. `whole` false says no
 * credential occurs whole in it, which a caller may know from one pass.
 */
export function openCodeSettleValue(values: readonly string[], text: string, settled: boolean, whole = true, starts = settled,
  scheme: OpenCodeSchemeOf = openCodeUnnamedScheme): OpenCodeSettledText {
  const ranges: Range[] = [];
  if (starts) {
    const suffixes = startingSuffixes(values, text, scheme);
    for (const length of suffixes.lengths) ranges.push([0, length]);
    // A value cut inside a protected value's run it began with, from half of it on (rule (4), review 43 B).
    if (settled && suffixes.cut > 0) ranges.push([0, suffixes.cut]);
  }
  if (whole) {
    for (const value of values) for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) ranges.push([at, at + value.length]);
  }
  if (settled) {
    const longest = values.reduce((most, value) => Math.max(most, value.length), 0);
    const firsts = new Set(values.map((value) => value.charCodeAt(0)));
    for (let start = Math.max(0, text.length - longest + 1); start < text.length; start += 1) {
      if (!firsts.has(text.charCodeAt(start))) continue;
      const run = text.slice(start);
      if (values.some((value) => value.length > run.length && value.startsWith(run) && run.length >= openCodeCredentialHalf(value, scheme))) {
        ranges.push([start, text.length]);
        break;
      }
    }
  }
  if (ranges.length === 0) return openCodeUnsettled(text);
  let shown = '';
  const spans: Range[] = [];
  let at = 0;
  for (const [from, to] of merged(ranges)) {
    shown += text.slice(at, from);
    spans.push([shown.length, shown.length + OPENCODE_CREDENTIAL_PLACEHOLDER.length]);
    shown += OPENCODE_CREDENTIAL_PLACEHOLDER;
    at = to;
  }
  return { text: shown + text.slice(at), spans };
}
