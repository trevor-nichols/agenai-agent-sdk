// ------------------------------------------------------------------------------------------------
//                fit.ts - The one fitter: a bounded field cut between units of its settled text (D56)
// ------------------------------------------------------------------------------------------------

import type { OpenCodeSettledText } from './credentialStream.js';

/** Request text, item titles and plan steps are carried as written; authentication labels on one line; every other field canonical. */
export type OpenCodeTextForm = 'verbatim' | 'canonical' | 'single_line';

type Unit = Readonly<{ text: string; blank: boolean; control: boolean; placeholder: boolean }>;

/** A code point each, and each placeholder the settlement put there one unit; a single-line field's control runs one space. */
function unitsOf({ text, spans }: OpenCodeSettledText, form: OpenCodeTextForm): Unit[] {
  const units: Unit[] = [];
  let span = 0;
  for (let at = 0; at < text.length;) {
    const placeholder = spans[span];
    if (placeholder?.[0] === at) {
      units.push({ text: text.slice(placeholder[0], placeholder[1]), blank: false, control: false, placeholder: true });
      [at, span] = [placeholder[1], span + 1];
      continue;
    }
    const character = String.fromCodePoint(text.codePointAt(at)!);
    at += character.length;
    const control = form === 'single_line' && /\p{Cc}/u.test(character);
    if (control && units.at(-1)?.control) continue;
    const shown = control ? ' ' : character;
    units.push({ text: shown, blank: /\s/u.test(shown), control, placeholder: false });
  }
  return units;
}

/**
 * The longest prefix of `settled`, settled whole first, cut only between units, within `maximum` UTF-16 units in the
 * field's form; undefined when it is blank. A canonical or single-line field has no surrounding whitespace and is
 * measured trimmed. A placeholder is never split, so a longer prefix is never shorter: the first unit that does not fit
 * ends the field, which is then the longest that does.
 */
export function fitOpenCodeSettled(settled: OpenCodeSettledText, maximum: number, form: OpenCodeTextForm): string | undefined {
  return fitOpenCodeSettledText(settled, maximum, form)?.text;
}

/** The same cut, with where each placeholder it kept lies, so a later check treats each as the one unit it is. */
export function fitOpenCodeSettledText(settled: OpenCodeSettledText, maximum: number, form: OpenCodeTextForm): OpenCodeSettledText | undefined {
  const units = unitsOf(settled, form);
  const trims = form !== 'verbatim';
  let start = 0;
  while (trims && start < units.length && units[start]!.blank) start += 1;
  let [length, end, kept] = [0, start, start];
  for (let index = start; index < units.length; index += 1) {
    length += units[index]!.text.length;
    if (length > maximum) break;
    end = index + 1;
    if (!units[index]!.blank) kept = end;
  }
  let text = '';
  const spans: [number, number][] = [];
  for (const unit of units.slice(start, trims ? kept : end)) {
    if (unit.placeholder) spans.push([text.length, text.length + unit.text.length]);
    text += unit.text;
  }
  return text.trim() ? { text, spans } : undefined;
}
