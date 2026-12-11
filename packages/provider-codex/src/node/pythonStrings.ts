/** CPython's Unicode whitespace includes U+001C–U+001F. */
export const pythonIsSpace = (character: string): boolean => /^[\p{White_Space}\u001c-\u001f]$/u.test(character);

export function pythonStrip(text: string): { start: number; end: number; text: string } {
  let start = 0;
  let end = text.length;
  while (start < end && pythonIsSpace(text[start]!)) start++;
  while (end > start && pythonIsSpace(text[end - 1]!)) end--;
  return { start, end, text: text.slice(start, end) };
}

export function pythonRstrip(text: string): string {
  let end = text.length;
  while (end > 0 && pythonIsSpace(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** str.splitlines recognizes more boundaries than open(..., newline=None). */
export function pythonSplitlines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split(/\r\n|[\n\r\v\f\u001c-\u001e\u0085\u2028\u2029]/u);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export const pythonUniversalNewlines = (text: string): string => text.replace(/\r\n?/gu, '\n');

// ------------------------------------------------------------------------------------------------
//                datetime.strptime
// ------------------------------------------------------------------------------------------------

/** `_strptime.TimeRE` for `%Y-%m-%dT%H:%M:%S`, compiled IGNORECASE; `\d` is any Unicode decimal digit. */
const D = String.raw`\p{Nd}`;
const ISO_SECONDS = new RegExp(String.raw`^(${D}{4})-(1[0-2]|0[1-9]|[1-9])-(3[01]|[12]${D}|0[1-9]|[1-9]| [1-9])[Tt]` +
  String.raw`(2[0-3]|[01]${D}|${D}):([0-5]${D}|${D}):(6[01]|[0-5]${D}|${D})$`, 'u');
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Unicode encodes each decimal digit run from zero, so a digit's value is its offset in its run of ten. */
function pythonInt(text: string): number {
  let value = 0;
  for (const digit of text.trim()) {
    const point = digit.codePointAt(0)!;
    let start = point;
    while (/\p{Nd}/u.test(String.fromCodePoint(start - 1))) start--;
    value = value * 10 + (point - start) % 10;
  }
  return value;
}

/** Whether `datetime.strptime(text, '%Y-%m-%dT%H:%M:%S')` returns: the whole text matched, then a real date and time. */
export function pythonStrptimeSeconds(text: string): boolean {
  const match = ISO_SECONDS.exec(text);
  if (match === null) return false;
  const [year, month, day, , , second] = match.slice(1).map(pythonInt) as [number, number, number, number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return year >= 1 && day <= MONTH_DAYS[month - 1]! + Number(month === 2 && leap) && second <= 59;
}
