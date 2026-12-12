// ------------------------------------------------------------------------------------------------
//                credentialBridge.ts - D56's published view across text a byte bound left out (item 6) - Dependencies: none
// ------------------------------------------------------------------------------------------------

type Range = readonly [start: number, end: number];

/**
 * What is published where a byte bound left text out joins the text shown before the cut to the text shown after it, so
 * the published view is matched across each cut as well as the native one (the settlement rule's union of both views): a value whose
 * beginning was shown before a cut and whose rest follows it is replaced, and a run reaching a cut stays pending while
 * nothing shown follows it. Over `text` (native, from native position `offset` to `stop`): each occurrence crossing a
 * cut, and each run crossing or reaching one still pending at `stop`, by native start, with whether it reaches `half` of
 * its value.
 */
export function openCodeBridgedMatches(input: {
  readonly values: readonly string[];
  readonly withheld: readonly Range[];
  readonly text: string;
  readonly offset: number;
  readonly stop: number;
  readonly half: (value: string) => number;
}): Readonly<{ occurrences: readonly Range[]; pending: ReadonlyMap<number, boolean> }> {
  const occurrences: Range[] = [];
  const pending = new Map<number, boolean>();
  const longest = input.values.reduce((most, value) => Math.max(most, value.length), 0);
  const left = (position: number) => input.withheld.some(([from, to]) => from <= position && position < to);
  for (const [from, to] of input.withheld) {
    if (to <= input.offset || longest < 2) continue;
    // The shown text around the cut: up to a value's length less one before it, and as much after it.
    const positions: number[] = [];
    for (let at = from - 1; at >= input.offset && positions.length < longest - 1; at -= 1) if (!left(at)) positions.unshift(at);
    const before = positions.length;
    let ended = false;
    for (let at = to; positions.length - before < longest - 1; at += 1) {
      if (at >= input.stop) {
        ended = true;
        break;
      }
      if (!left(at)) positions.push(at);
    }
    const shown = positions.map((at) => input.text[at - input.offset]).join('');
    for (const value of input.values) {
      for (let at = shown.indexOf(value); at >= 0; at = shown.indexOf(value, at + 1)) {
        if (at < before && at + value.length > before) occurrences.push([positions[at]!, positions[at + value.length - 1]! + 1]);
      }
      if (!ended) continue;
      for (let start = Math.max(0, shown.length - value.length + 1); start < before; start += 1) {
        if (shown.charCodeAt(start) !== value.charCodeAt(0) || !value.startsWith(shown.slice(start))) continue;
        const native = positions[start]!;
        pending.set(native, pending.get(native) === true || shown.length - start >= input.half(value));
      }
    }
  }
  return { occurrences, pending };
}
