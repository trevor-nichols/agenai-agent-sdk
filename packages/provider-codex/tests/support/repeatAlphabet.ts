// ------------------------------------------------------------------------------------------------
//                repeatAlphabet.ts - What Codex may send for an item it already ended, every sequence of it, and each one's exact publication - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * After an item `start ''`, `delta Hello`, `complete Hello`, Codex may send for the same native item: a start identical
 * to its first, a start with other text, more output, a completion identical to one it reported, or a completion with
 * other text (always the same other text, so a second one repeats the first).
 */
export const REPEATS = ['start_same', 'start_other', 'delta', 'complete_same', 'complete_other'] as const;
export type Repeat = (typeof REPEATS)[number];

/** Every sequence of up to `length` events. */
export const repeatSequences = (length: number): Repeat[][] => length === 0 ? [[]]
  : [...repeatSequences(length - 1), ...repeatSequences(length - 1).filter((sequence) => sequence.length === length - 1)
    .flatMap((sequence) => REPEATS.map((event) => [...sequence, event]))];

const START_TEXT: Readonly<Record<'start_same' | 'start_other', string>> = { start_same: '', start_other: 'New' };
const COMPLETION_TEXT: Readonly<Record<'complete_same' | 'complete_other', string>> = { complete_same: 'Hello', complete_other: 'Done' };

/** A guard may split one text fragment. Observe every character in order relative to lifecycle and diagnostics. */
export const textPublication = (piece: number, text: string) => Array.from(text, (character) => `text ${piece} ${character}`);

/**
 * Item 4's and the round's rule. Once an item ended nothing later reaches it: anything Codex sends for it (a start, the
 * same or not, output, a completion it did not already report) opens a piece of its own, with a diagnostic; a completion
 * it already reported for the native item is dropped, with a diagnostic, whichever piece is open. A start opens a piece
 * with its text; a start with the same open native ID updates it; output opens a piece that carries only text, as output Codex
 * sends for an item it never started does. A copy adds to the text only what extends what streamed. At the turn's end
 * an open piece is settled, never as completed.
 */
export function repeatExpected(sequence: readonly Repeat[]): string[] {
  const output = ['item.started 0', ...textPublication(0, 'Hello'), 'item.completed 0 completed'];
  const pieces = [{ started: true, ended: true, text: 'Hello' }];
  const completions = new Set(['Hello']);
  for (const [position, event] of sequence.entries()) {
    const completion = event === 'complete_same' || event === 'complete_other';
    if (completion && completions.has(COMPLETION_TEXT[event])) {
      output.push('codex_item_repeat_dropped');
      continue;
    }
    const start = event === 'start_same' || event === 'start_other';
    let piece = pieces.at(-1)!;
    if (piece.ended) {
      output.push('codex_item_repeat_published_separately');
      piece = { started: false, ended: false, text: '' };
      pieces.push(piece);
    }
    const index = pieces.length - 1;
    const update = start && piece.started;
    if (start && !update) {
      output.push(`item.started ${index}`);
      piece.started = true;
    }
    const text = start ? START_TEXT[event] : completion ? COMPLETION_TEXT[event] : piece.text + `D${position}`;
    if (text.startsWith(piece.text) && text.length > piece.text.length) {
      output.push(...textPublication(index, text.slice(piece.text.length)));
      piece.text = text;
    }
    if (update) output.push(`item.updated ${index} in_progress`);
    if (completion) {
      completions.add(text);
      piece.ended = true;
      output.push(`item.completed ${index} completed`);
    }
  }
  pieces.forEach((piece, index) => {
    if (piece.started && !piece.ended) output.push(`item.completed ${index} failed`);
  });
  return output;
}
