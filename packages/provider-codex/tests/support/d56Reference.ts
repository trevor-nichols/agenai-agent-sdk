/** Offline D56 oracle. Indices refer to native arrival order even inside a single value's view. */
interface Piece { readonly value: number; readonly text: string; readonly field?: number; readonly literal?: true }
export interface D56Spelling {
  readonly text: string;
  readonly token?: readonly [start: number, end: number];
  /** The length to measure when this spelling keeps only part of the exact value. */
  readonly exactLength?: number;
}

export function d56Reference(pieces: readonly Piece[], protectedValues: readonly string[], tokens: ReadonlyMap<string, string> = new Map()) {
  return d56ReferenceSpans(pieces, protectedValues.map((text) => {
    const token = tokens.get(text);
    if (token === undefined) return { text };
    const start = text.lastIndexOf(token);
    return { text, token: [start, start + token.length] };
  }));
}

/** Distinct rows may share a spelling. Each contributes the replacements its measured positions require. */
export function d56ReferenceSpans(pieces: readonly Piece[], spellings: readonly D56Spelling[]) {
  const text = pieces.map((piece) => piece.text).join('');
  const owners = pieces.flatMap(({ value, text }) => Array<number>(text.length).fill(value));
  const fields = pieces.flatMap(({ field = 0, text }) => Array<number>(text.length).fill(field));
  const native = pieces.flatMap(({ literal, text }) => Array<boolean>(text.length).fill(literal !== true));
  const indices = owners.map((_owner, index) => index);
  const publicFields = [...new Set(fields)].map((field) => indices.filter((index) => fields[index] === field));
  // Each public field's view, and each native value's own, which alone has a start of its own (rule (4)).
  const views = publicFields.flatMap((positions) => [{ positions, nativeValue: false }, ...[...new Set(positions.filter((index) => native[index]).map((index) => owners[index]))]
    .map((owner) => ({ positions: positions.filter((index) => native[index] && owners[index] === owner), nativeValue: true }))]);
  const replacements: Set<number>[] = [];
  for (const { positions, nativeValue } of views) {
    const view = positions.map((index) => text[index]).join('');
    for (const { text: value, token = [0, value.length], exactLength = token[1] - token[0] } of spellings) {
      const [tokenStart, tokenEnd] = token;
      const tokenPositions = Array.from({ length: tokenEnd - tokenStart }, (_, index) => tokenStart + index);
      const coversHalf = (from: number, to: number) => tokenPositions.filter((index) => from <= index && index < to).length * 2 >= exactLength;
      let leading = 0;
      for (let from = 1; nativeValue && from < value.length; from++) {
        let run = 0;
        while (run < view.length && from + run < value.length && view[run] === value[from + run]) run++;
        if (coversHalf(from, from + run)) leading = Math.max(leading, run);
      }
      for (let start = 0; start < view.length; start++) {
        const rest = view.slice(start);
        const length = rest.startsWith(value) ? value.length
          : coversHalf(0, rest.length) && value.startsWith(rest) ? rest.length
            : start === 0 ? leading : 0;
        if (length === 0) continue;
        const matched = new Set(positions.slice(start, start + length));
        for (let position = replacements.length - 1; position >= 0; position--) {
          if (![...replacements[position]!].some((index) => matched.has(index))) continue;
          for (const index of replacements.splice(position, 1)[0]!) matched.add(index);
        }
        replacements.push(matched);
      }
    }
  }
  const beginnings = new Set(replacements.map((matched) => Math.min(...matched)));
  const covered = new Set(replacements.flatMap((matched) => [...matched]));
  const result = new Map<number, string>();
  const publications = new Map<number, string>();
  let stream = '';
  for (const [index, owner] of owners.entries()) {
    const piece = beginnings.has(index) ? '[REDACTED]' : covered.has(index) ? '' : text[index]!;
    result.set(owner, (result.get(owner) ?? '') + piece);
    const field = fields[index]!;
    publications.set(field, (publications.get(field) ?? '') + piece);
    stream += piece;
  }
  return { stream, fields: publications, parts: [...result].sort(([a], [b]) => a - b).map(([, value]) => value), replacements };
}

export function d56Fit(raw: string, limit: number, canonical: boolean, values: readonly string[]) {
  const { replacements } = d56Reference([{ value: 0, text: raw }], values);
  const starts = new Map(replacements.map((span) => [Math.min(...span), Math.max(...span) + 1]));
  const atoms: string[] = [];
  for (let at = 0; at < raw.length;) {
    const end = starts.get(at);
    const character = String.fromCodePoint(raw.codePointAt(at)!);
    atoms.push(end === undefined ? character : '[REDACTED]');
    at = end ?? at + character.length;
  }
  while (canonical && atoms[0]?.trim() === '') atoms.shift();
  let width = 0;
  const firstTooWide = atoms.findIndex((atom) => (width += atom.length) > limit);
  const prefix = (firstTooWide < 0 ? atoms : atoms.slice(0, firstTooWide)).join('');
  return canonical ? prefix.trimEnd() || undefined : prefix;
}
