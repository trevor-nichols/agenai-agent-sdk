// ------------------------------------------------------------------------------------------------
//                minifiedText.ts - Recorded bundle text, found in any build of the same source whatever local names its minifier chose - Node test support
// ------------------------------------------------------------------------------------------------

/** Bare words of at most three characters that are never a minifier's: keywords and the globals the bundle names. */
const KEPT = new Set(['do', 'if', 'in', 'of', 'for', 'let', 'new', 'try', 'var', 'get', 'set', 'NaN', 'Map', 'Set', 'URL', 'Bun']);
/** Words after which a `/` opens a regular expression literal. */
const OPERAND = new Set(['return', 'typeof', 'case', 'in', 'of', 'void', 'delete', 'throw', 'new']);
const IDENTIFIER = /[A-Za-z_$][\w$]*/uy;
const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');

/** Where a string or template literal opened at `at` closes, past its closing quote (the end of the text, if none). */
function quoted(text: string, at: number): number {
  for (let index = at + 1; index < text.length; index += 1) {
    if (text[index] === '\\') index += 1;
    else if (text[index] === text[at]) return index + 1;
  }
  return text.length;
}

/** Where a regular expression literal opened at `at` ends, its flags included. */
function expression(text: string, at: number): number {
  let inClass = false;
  for (let index = at + 1; index < text.length; index += 1) {
    const char = text[index];
    if (char === '\\') index += 1;
    else if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (char === '/' && !inClass) return index + 1 + /^[a-z]*/u.exec(text.slice(index + 1))![0].length;
  }
  return text.length;
}

interface Compiled { readonly pattern: RegExp; readonly anchor: string; readonly names: readonly string[] }
const compiled = new Map<string, Compiled>();

/**
 * The pattern for `recorded`: each local name the minifier chose (a bare identifier of at most three characters, neither a
 * property, an object key nor a keyword) matches any identifier, the same one each time it recurs; property names, keys,
 * strings, templates and regular expression literals stay as recorded. `anchor` is its longest literal stretch.
 */
export function minifiedText(recorded: string): Compiled {
  const known = compiled.get(recorded);
  if (known) return known;
  let [source, literal, previous] = ['', '', ''];
  const pieces: string[] = [];
  const names: string[] = [];
  const flush = () => {
    if (!literal) return;
    source += escape(literal);
    pieces.push(literal);
    literal = '';
  };
  for (let at = 0; at < recorded.length;) {
    const char = recorded[at]!;
    const end = char === '"' || char === '\'' || char === '`' ? quoted(recorded, at)
      : char === '/' && (previous === '' || /[^\w$)\]]/u.test(previous)) ? expression(recorded, at) : undefined;
    if (end !== undefined) {
      [literal, previous, at] = [literal + recorded.slice(at, end), 'a', end];
      continue;
    }
    IDENTIFIER.lastIndex = at;
    const word = /[\w$]/u.test(recorded[at - 1] ?? '') ? undefined : IDENTIFIER.exec(recorded)?.[0];
    if (word === undefined) {
      literal += char;
      if (!/\s/u.test(char)) previous = char;
      at += 1;
      continue;
    }
    const key = (previous === '{' || previous === ',') && recorded[at + word.length] === ':';
    const property = recorded[at - 1] === '.' && recorded.slice(at - 3, at) !== '...';
    if (property || key || word.length > 3 || KEPT.has(word)) literal += word;
    else {
      flush();
      const index = names.indexOf(word);
      source += index >= 0 ? `\\k<n${index}>(?![\\w$])` : `(?<![\\w$])(?<n${names.push(word) - 1}>[A-Za-z_$][\\w$]*)`;
    }
    previous = OPERAND.has(word) ? '(' : 'a';
    at += word.length;
  }
  flush();
  const anchor = pieces.reduce((longest, piece) => (piece.length > longest.length ? piece : longest), '');
  const made = { pattern: new RegExp(source, 'gu'), anchor, names };
  compiled.set(recorded, made);
  return made;
}

export interface MinifiedOccurrence { readonly start: number; readonly end: number; readonly names: Readonly<Record<string, string>> }

/** Every place `text` holds `recorded`, its local names however renamed; `names` maps each recorded name to the one found. */
export function minifiedOccurrences(text: string, recorded: string, from = 0): readonly MinifiedOccurrence[] {
  const { pattern, anchor, names } = minifiedText(recorded);
  const reach = 4 * recorded.length + 64;
  const found = new Map<number, MinifiedOccurrence>();
  for (let at = text.indexOf(anchor, from); at >= 0 && anchor; at = text.indexOf(anchor, at + 1)) {
    const offset = Math.max(from, at - reach);
    for (const match of text.slice(offset, at + anchor.length + reach).matchAll(pattern)) {
      const start = offset + match.index;
      if (start > at || at >= start + match[0].length || found.has(start)) continue;
      found.set(start, { start, end: start + match[0].length,
        names: Object.fromEntries(names.map((name, index) => [name, match.groups![`n${index}`]!])) });
    }
  }
  return [...found.values()].sort((a, b) => a.start - b.start);
}
