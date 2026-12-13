// ------------------------------------------------------------------------------------------------
//                settlementCases.ts - D56's module driven as the mappers drive it, over exhaustive splits (checklist 6)
// ------------------------------------------------------------------------------------------------
// The protected-value sets, the driver of one public stream, and the cases each settlement test crosses: every cut, split,
// value count, chunking and final copy, and a value cut short by diverging text (tests/credentialSettlement*.test.ts).

import { createClaudeCodeRedactor } from '../../src/node/credentialText.js';
import type { NativeValue } from './credentialOracle.js';

export type Step = readonly ['push', string, number, string] | readonly ['end', string] | readonly ['settle'];

/** A protected-value set, the full native text, the value it is about, and an ordinary twin of that value. */
export const SETS = [
  { name: 'a single key', values: ['sk-FAKE-single-0001'], target: 'sk-FAKE-single-0001', text: 'Key: sk-FAKE-single-0001 ok', twin: 'ordinary-text-0001x' },
  { name: 'a value nested in the key\'s first half', values: ['sk-FAKE-nested-key-0002', 'FAKE-nes'], target: 'sk-FAKE-nested-key-0002',
    text: 'Key: sk-FAKE-nested-key-0002 ok', twin: 'ordinary-text-same-00002' },
  { name: 'a short value among ordinary words', values: ['hunter2'], target: 'hunter2', text: 'abchunting hunter2 abchunting', twin: 'plainer' },
  { name: 'a scheme token', values: ['tok-FAKE-scheme-00004'], target: 'tok-FAKE-scheme-00004', text: 'Authorization: Bearer tok-FAKE-scheme-00004 ok',
    twin: 'ordinary-scheme-00004' },
] as const;

export function drive(values: Parameters<typeof createClaudeCodeRedactor>[0], steps: readonly Step[]): string {
  const stream = createClaudeCodeRedactor(values).stream();
  let out = '';
  for (const step of steps) out += step[0] === 'push' ? stream.push(step[1], step[2], step[3]) : step[0] === 'end' ? stream.end(step[1]) : stream.settle();
  return out;
}

export interface Case {
  readonly steps: readonly Step[];
  readonly native: string;
  readonly values: readonly NativeValue[];
  /** The final copy, and the stream as it stands without it: for the copy published in a field of its own. */
  readonly copy?: string;
  readonly streamed: string;
}

/** The stream receives `text` up to `cut` as values split at `splits`, each in two chunks, then an optional final copy, then settles. */
export function arrange(text: string, cut: number, splits: readonly number[], chunk: number, copy: string | undefined, endFirst: boolean): Case {
  const bounds = [0, ...splits, cut];
  const steps: Step[] = [];
  const values: NativeValue[] = [];
  const ends: Step[] = [];
  for (let index = 0; index + 1 < bounds.length; index += 1) {
    const [start, end] = [bounds[index]!, bounds[index + 1]!];
    if (end <= start) continue;
    const id = `value:${index}`;
    const middle = Math.min(end, start + chunk);
    for (const [from, to] of [[start, middle], [middle, end]] as const) if (to > from) steps.push(['push', id, from, text.slice(from, to)]);
    (endFirst ? steps : ends).push(['end', id]);
    values.push({ start, text: text.slice(start, end) });
  }
  if (copy !== undefined) {
    steps.push(['push', 'copy', 0, copy], ['end', 'copy']);
    values.push({ start: 0, text: copy });
  }
  steps.push(...ends, ['settle']);
  return { steps, values, native: copy !== undefined && copy.length > cut ? copy : text.slice(0, cut), streamed: text.slice(0, cut), ...(copy === undefined ? {} : { copy }) };
}

export function* cases(text: string, from: number, to: number): Generator<Case> {
  const near = (position: number) => position > 0 && position >= from - 1 && position <= to + 1;
  for (const cut of new Set([...Array.from({ length: to - from + 2 }, (_, index) => from + index), text.length])) {
    if (cut < 1 || cut > text.length) continue;
    const copies = [undefined, text, `${text.slice(0, cut)}# end`, ...(cut < to ? [text.slice(0, to)] : []),
      ...Array.from({ length: Math.max(0, to - Math.max(cut, from) - 1) }, (_, index) => text.slice(0, Math.max(cut, from) + 1 + index))];
    const splits: number[][] = [[]];
    for (let first = 1; first < cut; first += 1) {
      if (!near(first)) continue;
      splits.push([first]);
      for (let second = first + 1; second < cut; second += 1) if (near(second)) splits.push([first, second]);
    }
    for (const split of splits) {
      for (const copy of split.length === 2 ? [undefined, text, copies[copies.length - 1]] : copies) {
        for (const endFirst of [true, false]) {
          for (const chunk of split.length === 0 ? Array.from({ length: cut + 1 }, (_, index) => index) : [Math.ceil((to - from) / 2)]) {
            yield arrange(text, cut, split, chunk, copy, endFirst);
          }
        }
      }
    }
  }
}

/** The value cut short at every length by diverging text, each split into one or two values, ended before or after an equal copy. */
export function* diverging(text: string, from: number, target: string): Generator<Case> {
  for (let length = 1; length < target.length; length += 1) {
    const cut = `${text.slice(0, from)}${target.slice(0, length)}#${text.slice(from + target.length)}`;
    for (let split = Math.max(1, from - 1); split <= from + length + 2; split += 1) {
      for (const endFirst of [true, false]) {
        for (const copy of [undefined, cut]) yield arrange(cut, cut.length, split < cut.length ? [split] : [], Math.ceil(length / 2), copy, endFirst);
      }
    }
  }
}
