// ------------------------------------------------------------------------------------------------
//                spellingWalks.ts - How often the spelling reader walks a text's tokens, the costly part of a parse
// ------------------------------------------------------------------------------------------------
// `parseCredentialJson` runs `JSON.parse`, then (for a text with an escape or a number literal `String()` would change) matches
// the text's tokens, a global regular expression's `exec` from the start of the text to its end, to keep each field's spelling.
// A read through the instance's parsed documents (parsedJson.ts) runs `JSON.parse` every time and the walk only when it has not
// kept the text's spellings, so the walks of a text are what tell a kept text from one parsed afresh. A walk is counted at its
// first match: a global expression's `exec` of a tracked text from its start.

import type { TestContext } from 'node:test';

type Exec = (this: RegExp, input: string) => RegExpExecArray | null;

/** Counts each walk of one of `texts`, by text, and the UTF-16 units walked, until `stop()` (or the end of the test). */
export function countWalks(t: Pick<TestContext, 'after'>, texts: Iterable<string>) {
  const tracked = new Set(texts);
  const counted = { walks: new Map<string, number>(), units: 0 };
  const original = RegExp.prototype.exec as Exec;
  const counting: Exec = function (this: RegExp, input: string) {
    if (this.global && this.lastIndex === 0 && tracked.has(input)) {
      counted.walks.set(input, (counted.walks.get(input) ?? 0) + 1);
      counted.units += input.length;
    }
    return original.call(this, input);
  };
  RegExp.prototype.exec = counting as typeof RegExp.prototype.exec;
  const stop = () => { if (RegExp.prototype.exec === (counting as unknown)) RegExp.prototype.exec = original as typeof RegExp.prototype.exec; };
  t.after(stop);
  return { counted, stop, walks: (text: string) => counted.walks.get(text) ?? 0 };
}

/** How many walks of `text` `work` makes. */
export function walksIn(text: string, work: () => void): number {
  const after: (() => void)[] = [];
  const { walks, stop } = countWalks({ after: (done) => { after.push(done as () => void); } }, [text]);
  try {
    work();
  } finally {
    stop();
  }
  return walks(text);
}
