/** Rust's char::is_whitespace uses Unicode White_Space; U+FEFF is literal. */
export const rustIsSpace = (character: string): boolean => /^\p{White_Space}$/u.test(character);
export const rustTrimStart = (text: string): string => text.replace(/^\p{White_Space}+/u, '');

export function rustTrim(text: string): { text: string; start: number } {
  const leading = rustTrimStart(text);
  return { text: leading.replace(/\p{White_Space}+$/u, ''), start: text.length - leading.length };
}
