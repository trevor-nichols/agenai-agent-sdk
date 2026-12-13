// ------------------------------------------------------------------------------------------------
//                credentialText.ts - D56: protected values in native values and public streams (checklist 6)
// ------------------------------------------------------------------------------------------------
// Two views of the same native text: (a) each native value on its own, ending where it ends; (b) each
// public stream's concatenation (what the application sees), ending when the stream settles (item end,
// cut or teardown). In each view a whole protected value is replaced; a prefix run followed by
// diverging text is ordinary, whatever its length; a prefix run still pending when the view's text
// ends is replaced if it is at least half the value (protected scheme values are their token alone).
// In view (a), a run at a value's start that equals a suffix of a protected value is replaced too when
// it is at least half the value, because a continuation (a cut reply resumed in a new message) can
// begin there. A middle run of at least half the value is also replaced, even if other text follows it (rule 4). A stream publishes its concatenation with the union of both views' replacements, each
// maximal replaced run as one placeholder, and holds text until every view covering it resolved it.
// A native value may sit in several segments around provider text (a diff's line prefixes): its view
// reads its own joined text. Views always match native text, so a placeholder never resets one.

import { claudeCodeLearnedText, type ClaudeCodeProtection } from './credentialVariables.js';

export const CLAUDE_CODE_PLACEHOLDER = '[REDACTED]';

/** Published text in order: ordinary text, or one placeholder standing for a hidden run. */
export interface ClaudeCodeSegment {
  readonly text: string;
  readonly placeholder: boolean;
}

export interface ClaudeCodeStreamEntry {
  /** The native value this text belongs to; entries sharing an id are segments of one value. */
  readonly id: string;
  /** Where the text begins in the stream's concatenation. */
  readonly at: number;
  readonly text: string;
}

export interface ClaudeCodePublicStream {
  /** Text the native value `id` reports from concatenation position `at`; returns the text now resolved. */
  readonly push: (id: string, at: number, text: string) => string;
  /** Several entries at once (a rendered diff), resolved once. */
  readonly write: (entries: readonly ClaudeCodeStreamEntry[]) => string;
  /** The native values `ids` ended. */
  readonly end: (...ids: readonly string[]) => string;
  /** The stream settled: every value ended and the concatenation ends here. */
  readonly settle: () => string;
}

type Range = readonly [number, number];
interface Part { readonly segments: { start: number; length: number }[]; text: string; ended: boolean; head?: number; fixed?: readonly Range[] }

/**
 * A redactor over a set of protected values that may grow (`learn`). Every stream it made reads the current set from its next
 * resolution on, over the native text it already holds, so a value learned later never restarts matching at a cut.
 */
export function createClaudeCodeRedactor(values: readonly ClaudeCodeProtection[]) {
  const protections = new Map<string, ClaudeCodeProtection>();
  let protectedValues: string[] = [];
  let longest = 0;
  /** Each value's proper prefixes, keyed by their last character. */
  let prefixes = new Map<string, { readonly value: string; readonly length: number; readonly half: boolean }[]>();
  /** Rule (4) candidates indexed by their first character. Each starts strictly inside a credential. */
  let continuations = new Map<string, { suffix: string; minimum: number }[]>();
  function configure(next: readonly ClaudeCodeProtection[]): boolean {
    const before = protections.size;
    for (const entry of next) if (claudeCodeLearnedText(entry)) protections.set(JSON.stringify(entry), entry);
    if (before === protections.size) return false;
    protectedValues = [...new Set([...protections.values()].map(claudeCodeLearnedText))];
    longest = Math.max(0, ...protectedValues.map((value) => value.length));
    prefixes = new Map();
    continuations = new Map();
    for (const entry of protections.values()) {
      const value = claudeCodeLearnedText(entry);
      const reading = typeof entry !== 'string' && 'prefixMinimum' in entry;
      const [start, end] = typeof entry === 'string' || reading ? [0, value.length] as const : [entry.tokenStart, entry.tokenEnd] as const;
      const half = Math.ceil((end - start) / 2);
      const prefixMinimum = reading ? entry.prefixMinimum : start + half;
      for (let length = value.length - 1; length > 0; length -= 1) {
        const entries = prefixes.get(value[length - 1]!) ?? [];
        entries.push({ value, length, half: length >= prefixMinimum });
        prefixes.set(value[length - 1]!, entries);
      }
      if (reading) continue;
      for (let at = 1; at <= end - half; at += 1) {
        const first = value[at]!;
        const candidates = continuations.get(first) ?? [];
        // A run starting in the scheme must reach half the token before any of the run is hidden.
        candidates.push({ suffix: value.slice(at), minimum: Math.max(0, start - at) + half });
        continuations.set(first, candidates);
      }
    }
    return true;
  }
  configure(values);

  /** Every whole occurrence (overlapping ones included) inside `text` from `from`, as [start, end). */
  function occurrences(text: string, from = 0): Range[] {
    const found: Range[] = [];
    for (const value of protectedValues) {
      for (let at = text.indexOf(value, from); at >= 0; at = text.indexOf(value, at + 1)) found.push([at, at + value.length]);
    }
    return found;
  }

  /** Prefix runs pending at the end of `text`: each start whose suffix is a proper prefix of a value, and whether it reaches half. */
  function pending(text: string): { readonly start: number; readonly half: boolean }[] {
    const runs: { start: number; half: boolean }[] = [];
    for (const { value, length, half } of prefixes.get(text[text.length - 1] ?? '') ?? []) {
      if (length <= text.length && text.endsWith(value.slice(0, length))) runs.push({ start: text.length - length, half });
    }
    return runs;
  }

  /** Longest qualifying initial continuation, including a middle run followed by ordinary text. */
  function head(text: string, ended: boolean): number | 'pending' {
    let found = 0;
    for (const { suffix, minimum } of continuations.get(text[0]!) ?? []) {
      let length = 0;
      while (length < text.length && length < suffix.length && text[length] === suffix[length]) length += 1;
      if (!ended && length === text.length && length < suffix.length) return 'pending';
      if (length >= minimum) found = Math.max(found, length);
    }
    return found;
  }

  function render(text: string, hidden: readonly boolean[], previous = false): string {
    let out = '';
    for (let index = 0; index < text.length; index += 1) {
      if (!hidden[index]) out += text[index];
      else if (index === 0 ? !previous : !hidden[index - 1]) out += CLAUDE_CODE_PLACEHOLDER;
    }
    return out;
  }

  /** Whole occurrences only: for text a stream already resolved, or a guard applied a second time. */
  function wholeMask(text: string): boolean[] {
    const hidden = Array.from({ length: text.length }, () => false);
    for (const [from, to] of occurrences(text)) hidden.fill(true, from, to);
    return hidden;
  }

  /** One whole native value on its own, ending where it ends (view (a)): whole occurrences, its pending end and its start (rule 4). */
  function valueMask(text: string): boolean[] {
    const hidden = wholeMask(text);
    for (const run of pending(text)) if (run.half) hidden.fill(true, run.start, text.length);
    hidden.fill(true, 0, head(text, true) as number);
    return hidden;
  }

  /** The published text as segments, each maximal hidden run one placeholder segment: its span comes from the settlement. */
  function segments(text: string, hidden: readonly boolean[]): ClaudeCodeSegment[] {
    const out: ClaudeCodeSegment[] = [];
    for (let from = 0; from < text.length;) {
      let to = from + 1;
      while (to < text.length && hidden[to] === hidden[from]) to += 1;
      out.push(hidden[from] ? { text: CLAUDE_CODE_PLACEHOLDER, placeholder: true } : { text: text.slice(from, to), placeholder: false });
      from = to;
    }
    return out;
  }

  const redact = (text: string): string => (!longest || !text ? text : render(text, wholeMask(text)));
  const redactValue = (text: string): string => (!longest || !text ? text : render(text, valueMask(text)));
  /** `value`: one whole native value settled by D56 (view (a)); `whole`: text already settled, whole occurrences only. */
  const settle = (text: string, kind: 'value' | 'whole'): ClaudeCodeSegment[] =>
    (!longest || !text ? (text ? [{ text, placeholder: false }] : []) : segments(text, kind === 'value' ? valueMask(text) : wholeMask(text)));
  /**
   * A whole native value's settlement between raw positions `from` and `to`: a field derived from it (a relative path, an MCP tool's
   * server or name) is cut from the whole value's published form, a run across a cut one placeholder (D56's bounded-field rule).
   */
  const settleRange = (text: string, from: number, to = text.length): ClaudeCodeSegment[] =>
    (!longest ? (to > from ? [{ text: text.slice(from, to), placeholder: false }] : []) : segments(text.slice(from, to), valueMask(text).slice(from, to)));

  /** A value's own text from `from` to `to`, as ranges of the concatenation. */
  function place(part: Part, from: number, to: number): Range[] {
    const ranges: Range[] = [];
    let offset = 0;
    for (const segment of part.segments) {
      const start = Math.max(from, offset);
      const end = Math.min(to, offset + segment.length);
      if (start < end) ranges.push([segment.start + start - offset, segment.start + end - offset]);
      offset += segment.length;
    }
    return ranges;
  }
  const startOf = (part: Part, index: number) => place(part, index, index + 1)[0]?.[0]
    ?? part.segments.at(-1)!.start + part.segments.at(-1)!.length;

  function stream(): ClaudeCodePublicStream {
    let native = '';
    let position = 0;
    let previous = false;
    let observedProtections = protections.size;
    let settled = false;
    const parts = new Map<string, Part>();

    function accept(id: string, at: number, text: string): void {
      if (!text) return;
      // A copy is positional: one that disagrees with the text it overlaps is not of this stream and proves nothing.
      if (native.slice(at, at + text.length) !== text.slice(0, Math.max(0, native.length - at))) return;
      const part = parts.get(id);
      const last = part?.segments.at(-1);
      if (part && !part.ended && last) {
        if (last.start + last.length === at) last.length += text.length;
        else part.segments.push({ start: at, length: text.length });
        part.text += text;
      } else parts.set(id, { segments: [{ start: at, length: text.length }], text, ended: false });
      if (at + text.length > native.length && at <= native.length) native += text.slice(native.length - at);
    }

    function resolve(): string {
      if (observedProtections !== protections.size) {
        for (const part of parts.values()) { delete part.head; delete part.fixed; }
        observedProtections = protections.size;
      }
      if (!longest) {
        const out = native.slice(position);
        position = native.length;
        return out;
      }
      const from = Math.max(0, position - longest);
      const hidden = Array.from({ length: native.length - from }, () => false);
      const hide = ([start, end]: Range) => { if (end > from) hidden.fill(true, Math.max(start, from) - from, end - from); };
      for (const range of occurrences(native, from)) hide(range);
      let resolved = native.length;
      for (const run of pending(native)) {
        if (!settled) resolved = Math.min(resolved, run.start);
        else if (run.half) hide([run.start, native.length]);
      }
      for (const part of parts.values()) {
        const start = part.head ?? head(part.text, part.ended);
        if (start === 'pending') resolved = Math.min(resolved, part.segments[0]!.start);
        else {
          part.head = start;
          for (const range of place(part, 0, start)) hide(range);
        }
        if (part.segments.length > 1) {
          // A value around provider text: its own whole occurrences, fixed once it ended.
          const ranges = part.fixed ?? occurrences(part.text).flatMap(([a, b]) => place(part, a, b));
          if (part.ended) part.fixed = ranges;
          for (const range of ranges) hide(range);
        }
        for (const run of pending(part.text)) {
          if (!part.ended) resolved = Math.min(resolved, startOf(part, run.start));
          else if (run.half) for (const range of place(part, run.start, part.text.length)) hide(range);
        }
      }
      const until = Math.max(position, resolved);
      const out = render(native.slice(position, until), hidden.slice(position - from, until - from), previous);
      if (until > position) previous = hidden[until - 1 - from] === true;
      position = until;
      return out;
    }

    return Object.freeze({
      push(id: string, at: number, text: string): string {
        accept(id, at, text);
        return resolve();
      },
      write(entries: readonly ClaudeCodeStreamEntry[]): string {
        for (const entry of entries) accept(entry.id, entry.at, entry.text);
        return resolve();
      },
      end(...ids: readonly string[]): string {
        for (const id of ids) {
          const part = parts.get(id);
          if (part) part.ended = true;
        }
        return resolve();
      },
      settle(): string {
        settled = true;
        for (const part of parts.values()) part.ended = true;
        return resolve();
      },
    });
  }

  return { redact, redactValue, settle, settleRange, stream, learn: configure };
}
