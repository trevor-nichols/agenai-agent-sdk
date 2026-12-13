// ------------------------------------------------------------------------------------------------
//                d56Oracle.ts - D56's formal statement computed from a stream's full native text - Node test support
// ------------------------------------------------------------------------------------------------

const PLACEHOLDER = '[REDACTED]';

/**
 * A field: one native value is its own view on both counts, so its reference is a stream of that value alone.
 */
export const fieldOracle = (value: string, protectedValues: readonly string[], schemeOf?: TokenOf): string =>
  oracle([value], protectedValues, '', schemeOf);

/** A field's reference with where each of its placeholders lies. */
export const fieldSettlement = (value: string, protectedValues: readonly string[], schemeOf?: TokenOf) =>
  settledOracle([value], claimsFor(protectedValues, schemeOf));

/**
 * What a stream still holds of `text`, its last native value from that value's start, while the value continues and its
 * views have not ended: all of it while it is a run from inside a protected value that leaves at least half of the value
 * from the run's start on and has not reached its end (rule (4): each value's start waits until that is known);
 * otherwise everything from the earliest run that is still a proper beginning of a protected value up to the end.
 */
export function heldRun(text: string, protectedValues: readonly string[]): string {
  const inside = (value: string) => Array.from({ length: Math.floor(value.length / 2) }, (_, index) => index + 1)
    .some((at) => value.length - at > text.length && value.startsWith(text, at));
  if (protectedValues.some(inside)) return text;
  for (let start = 0; start < text.length; start += 1) {
    const run = text.slice(start);
    if (protectedValues.some((value) => value.length > run.length && value.startsWith(run))) return run;
  }
  return '';
}

/**
 * The reference, from the full native text: in each view (every native value on its own, and the stream's whole text),
 * every whole protected value is replaced, and a run matching a value's beginning that is still pending where the view
 * ends is replaced from half of the value on (half its token for a scheme value), or when a later copy holds the view's
 * text up to the run and then the whole value at the same position; and, in each value's own view, rule (4)
 * replaces a protected value's last characters a value begins with, from half of it on, and a value that is all a run
 * starting inside a protected value and cut before its end, from half of it on. The published text is the native
 * text with the union of both views' replacements: one placeholder each, those that share characters as one.
 */
type TokenOf = (value: string) => number | readonly [number, number] | undefined;
export type D56Claim = Readonly<{ text: string; token?: readonly [number, number]; wholeOnly?: true }>;

function claimsFor(values: readonly string[], schemeOf?: TokenOf): D56Claim[] {
  return values.map((text) => {
    const token = schemeOf?.(text);
    return { text, token: typeof token === 'number' ? [token, text.length] : token };
  });
}

export function oracle(values: readonly string[], protectedValues: readonly string[], later = '', schemeOf?: TokenOf): string {
  return claimOracle(values, claimsFor(protectedValues, schemeOf), later);
}

/** Keep independent source claims even when two of them have the same text. */
export function claimOracle(values: readonly string[], claims: readonly D56Claim[], later = ''): string {
  return settledOracle(values, claims, later).text;
}

function settledOracle(values: readonly string[], claims: readonly D56Claim[], later = '') {
  const text = values.join('');
  const replaced: [number, number][] = [];
  // Rule (4), in each native value's own view: OpenCode continues a cut response in a new value, so a value that begins
  // with a protected value's last characters, from half of it (of its token) on, has them replaced.
  // Review 43 B: so does a value that is all a run starting inside a protected value and cut before its end, from half of it on.
  // Review 44 B: and a value beginning with such a run, from half of it on, whatever follows the run in that value.
  const begins = (start: number, end: number) => {
    const own = text.slice(start, end);
    for (const { text: value, token = [0, value.length], wholeOnly } of claims) {
      if (wholeOnly) continue;
      const [first, last] = token;
      const half = Math.ceil((last - first) / 2);
      const covered = (at: number, length: number) => Math.max(0, Math.min(at + length, last) - Math.max(at, first));
      for (let at = 1; value.length - at >= half; at += 1) {
        if (value[at] !== own[0]) continue;
        if (own.startsWith(value.slice(at)) && covered(at, value.length - at) >= half) replaced.push([start, start + value.length - at]);
        else if (covered(at, own.length) >= half && value.slice(at).startsWith(own)) replaced.push([start, end]);
        for (let length = value.length - at - 1; length >= half; length -= 1) {
          if (!own.startsWith(value.slice(at, at + length)) || covered(at, length) < half) continue;
          replaced.push([start, start + length]);
          break;
        }
      }
    }
  };
  const view = (start: number, end: number, copy = '') => {
    const own = text.slice(start, end);
    for (const { text: value, token: [first, last] = [0, value.length], wholeOnly } of claims) {
      for (let at = 0; at + value.length <= own.length; at += 1) if (own.startsWith(value, at)) replaced.push([start + at, start + at + value.length]);
      if (wholeOnly) continue;
      const half = first + Math.ceil((last - first) / 2);
      for (let at = 0; at < own.length; at += 1) {
        const run = own.slice(at);
        // A later copy proves a value's start only where it holds the view's text up to the run, then all of the value.
        const proven = copy.startsWith(text.slice(0, start + at)) && copy.startsWith(value, start + at);
        if (value.length > run.length && value.startsWith(run) && (run.length >= half || proven)) replaced.push([start + at, end]);
      }
    }
  };
  // A later copy in another field (a rewritten ended text) may add a replacement to the stream's view, never release one.
  view(0, text.length, later);
  let at = 0;
  for (const value of values) {
    view(at, at + value.length);
    begins(at, at + value.length);
    at += value.length;
  }
  // Replacements that share characters are one; touching ones are two.
  let shown = '';
  const spans: [number, number][] = [];
  let index = 0;
  for (const [start, end] of replaced.sort((left, right) => left[0] - right[0] || right[1] - left[1])) {
    if (end <= index) continue;
    if (start >= index) {
      shown += text.slice(index, start);
      spans.push([shown.length, shown.length + PLACEHOLDER.length]);
      shown += PLACEHOLDER;
      index = end;
    } else index = end;
  }
  return { text: shown + text.slice(index), spans };
}
