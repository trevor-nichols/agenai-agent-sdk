// ------------------------------------------------------------------------------------------------
//                credentialOracle.ts - D56's formal statement as a reference, from the full native text
// ------------------------------------------------------------------------------------------------
// Written apart from the guard. Two views of a settled public stream: its native concatenation, and each
// native value on its own (its characters at their places in the concatenation, contiguous or around
// provider text). In each view every whole occurrence of a protected value is hidden, a prefix run
// followed by diverging text stays, and a prefix run still pending where the view's text ends is hidden
// when it is at least half the value; in a native value's own view, a run at its start that equals a
// suffix or middle of a protected value is hidden too if it spans at least half that credential (rule 4). The stream publishes its
// concatenation with the union hidden, each run of hidden characters as one placeholder.

import { PLACEHOLDER } from './routes.js';

export interface NativeValue {
  readonly text: string;
  /** Where the value's text begins in the stream's concatenation. */
  readonly start?: number;
  /** For a value in several segments: each character's place in the concatenation. */
  readonly positions?: readonly number[];
}

type OracleProtection = string | Readonly<{ text: string; tokenStart: number; tokenEnd: number }>
  | Readonly<{ text: string; prefixMinimum: number }>;

function hiddenMask(protectedValues: readonly OracleProtection[], native: string, values: readonly NativeValue[]): boolean[] {
  const hidden = Array.from({ length: native.length }, () => false);
  const candidates = protectedValues.map((entry) => typeof entry === 'string' ? { text: entry, tokenStart: 0, tokenEnd: entry.length } : entry);
  const longest = Math.max(0, ...candidates.map(({ text }) => text.length));
  const reachesHalf = (entry: typeof candidates[number], from: number, to: number) =>
    'prefixMinimum' in entry ? from === 0 && to >= entry.prefixMinimum
      : 2 * (Math.min(to, entry.tokenEnd) - Math.max(from, entry.tokenStart)) >= entry.tokenEnd - entry.tokenStart;
  const views = [{ view: { start: 0, text: native } as NativeValue, own: false }, ...values.map((value) => ({ view: value, own: true }))];
  for (const { view, own } of views) {
    const hide = (from: number, to: number) => {
      for (let index = from; index < to; index += 1) hidden[view.positions ? view.positions[index]! : (view.start ?? 0) + index] = true;
    };
    for (const { text: value } of candidates) {
      for (let at = view.text.indexOf(value); at >= 0; at = view.text.indexOf(value, at + 1)) hide(at, at + value.length);
    }
    // A pending run is shorter than the value it is a prefix of.
    for (let at = Math.max(0, view.text.length - longest); at < view.text.length; at += 1) {
      const run = view.text.slice(at);
      if (candidates.some((entry) => entry.text.length > run.length && entry.text.startsWith(run) && reachesHalf(entry, 0, run.length))) {
        hide(at, view.text.length);
        break;
      }
    }
    if (!own) continue;
    for (const entry of candidates) {
      if (!view.text) continue;
      for (let from = entry.text.indexOf(view.text[0]!, 1); from !== -1; from = entry.text.indexOf(view.text[0]!, from + 1)) {
        for (let end = Math.min(entry.text.length, from + view.text.length); end > from && reachesHalf(entry, from, end); end -= 1) {
          if (view.text.startsWith(entry.text.slice(from, end))) {
            hide(0, end - from);
            break;
          }
        }
      }
    }
  }
  return hidden;
}

export function expectedStream(protectedValues: readonly OracleProtection[], native: string, values: readonly NativeValue[] = []): string {
  const hidden = hiddenMask(protectedValues, native, values);
  let published = '';
  for (let index = 0; index < native.length; index += 1) {
    if (!hidden[index]) published += native[index];
    else if (index === 0 || !hidden[index - 1]) published += PLACEHOLDER;
  }
  return published;
}

/** One whole native value published on its own (a final value, a progress or any other field). */
export const expectedValue = (protectedValues: readonly OracleProtection[], text: string): string =>
  expectedStream(protectedValues, text, [{ start: 0, text }]);

/** A whole native value's published units: each code point, or one placeholder per hidden run (from the mask, never a text search). */
export function expectedUnits(protectedValues: readonly OracleProtection[], text: string): readonly OracleUnit[] {
  const hidden = hiddenMask(protectedValues, text, [{ start: 0, text }]);
  const units: { text: string; placeholder: boolean }[] = [];
  for (let index = 0; index < text.length;) {
    if (hidden[index]) {
      if (index === 0 || !hidden[index - 1]) units.push({ text: PLACEHOLDER, placeholder: true });
      index += 1;
      continue;
    }
    const point = String.fromCodePoint(text.codePointAt(index)!);
    units.push({ text: point, placeholder: false });
    index += point.length;
  }
  return units;
}

export type OracleUnit = Readonly<{ text: string; placeholder: boolean }>;

/** Provider-written text as units: its code points. */
export const providerUnits = (text: string): readonly OracleUnit[] => [...text].map((point) => ({ text: point, placeholder: false }));

/**
 * The bound over published units, as the ruling states it: leading whitespace off a canonical field (`both`), then the longest
 * prefix of units within `maximum` (UTF-16 code units or UTF-8 bytes), then trailing whitespace off (`both` or `end`).
 */
export function expectedFit(units: readonly OracleUnit[], maximum: number, trim: 'none' | 'end' | 'both', unit: 'utf16' | 'utf8' = 'utf16'): string {
  const size = (text: string) => (unit === 'utf8' ? Buffer.byteLength(text, 'utf8') : text.length);
  const blank = (entry: OracleUnit) => !entry.placeholder && entry.text.trim() === '';
  let from = 0;
  if (trim === 'both') while (from < units.length && blank(units[from]!)) from += 1;
  let used = 0;
  let to = from;
  while (to < units.length && used + size(units[to]!.text) <= maximum) used += size(units[to++]!.text);
  if (trim !== 'none') while (to > from && blank(units[to - 1]!)) to -= 1;
  return units.slice(from, to).map((entry) => entry.text).join('');
}
