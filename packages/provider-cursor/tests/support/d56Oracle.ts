// ------------------------------------------------------------------------------------------------
//                 d56Oracle.ts - Full-text D56 reference without an incremental scanner
// ------------------------------------------------------------------------------------------------

// `start` marks a piece published apart from its value's stream that still continues the value:
// rule (4) applies at its start as at the value's own.
export type Piece = { value: number; text: string; start?: true };
export type FieldPiece = Piece & { field: 'delta stream' | 'standalone field' | 'separate final field' };

type Tokens = Readonly<Record<string, readonly { at: number; count: number }[]>>;
// A profile with an entry is learned from that MCP entry instead of being declared.
export type D56Profile = {
  readonly name: string; readonly candidates: readonly string[]; readonly subject: string;
  readonly entry?: { readonly field: 'headers' | 'env'; readonly name: string; readonly tokenRange: readonly [number, number] };
};

export const profiles: readonly D56Profile[] = [
  { name: 'single', candidates: ['ABCDE'], subject: 'ABCDE' },
  { name: 'overlap', candidates: ['ABCXYZ12', 'BCX'], subject: 'ABCXYZ12' },
  { name: 'ordinary word', candidates: ['hunter2', 'hunt'], subject: 'hunting' },
  // A declared value shaped like a scheme value is opaque: no reader recorded its token.
  { name: 'declared scheme shape', candidates: ['Token abc'], subject: 'Token abc' },
  // An unlisted Authorization scheme, and a genuine scheme under a credential-term name. Each token
  // is under the floor, so the whole value alone is protected and its threshold counts the token.
  { name: 'Authorization scheme', candidates: ['Bot abcd'], subject: 'Bot abcd',
    entry: { field: 'headers', name: 'Authorization', tokenRange: [4, 8] } },
  { name: 'credential-name scheme', candidates: ['HOBA abcd'], subject: 'HOBA abcd',
    entry: { field: 'env', name: 'API_SECRET', tokenRange: [5, 9] } },
  // A token at the floor under a credential-term name is protected alone, beside the whole value.
  { name: 'credential-name scheme at the floor', candidates: ['hoba abcdefgh', 'abcdefgh'], subject: 'hoba abcdefgh',
    entry: { field: 'headers', name: 'X-Api-Key', tokenRange: [5, 13] } },
];

export function profileTokens({ entry, subject }: D56Profile): Tokens {
  if (!entry) return {};
  const [start, end] = entry.tokenRange;
  let raw = 0;
  let at = 0;
  let count = 0;
  let encoded = '';
  for (const character of subject) {
    const fragment = JSON.stringify(character).slice(1, -1);
    if (raw < start) at += fragment.length;
    else if (raw < end) count += fragment.length;
    raw += character.length;
    encoded += fragment;
  }
  return { [encoded]: [{ at, count }], [subject]: [{ at: start, count: end - start }] };
}
export function profileServers({ entry, subject }: D56Profile) {
  if (!entry) return undefined;
  return { relay: entry.field === 'headers' ? { url: 'https://example.invalid/mcp', headers: { [entry.name]: subject } }
    : { command: 'mcp-remote', env: { [entry.name]: subject } } };
}

const maskToken = Symbol('credential replacement');
function decisions(pieces: readonly Piece[], protectedValues: readonly string[], evidenced: readonly number[][] = [], tokens: Tokens = {},
  native = true) {
  const source = pieces.flatMap(({ value, text, start }) => text.split('').map((character, index) => ({ value, character,
    start: start === true && index === 0 })));
  const masked = new Map<number, Set<number>>();
  function calculate(indices: number[], native: boolean) {
    const text = indices.map((offset) => source[offset]!.character).join('');
    // Rule (4) applies at the value's start and at each piece within it published apart.
    const starts = native ? indices.flatMap((offset, at) => at === 0 || source[offset]!.start ? [at] : []) : [];
    for (const token of protectedValues) {
      const spans = Object.hasOwn(tokens, token) ? tokens[token]! : [{ at: 0, count: token.length }];
      const coversHalf = (from: number, to: number) => spans.some(({ at, count }) => {
        let covered = 0;
        for (let offset = at; offset < at + count; offset++) if (offset >= from && offset < to) covered++;
        return covered * 2 >= count;
      });
      for (let start = 0; start < text.length; start++) {
        const suffix = text.slice(start);
        const length = suffix.startsWith(token) ? token.length
          : token.startsWith(suffix) && coversHalf(0, suffix.length) ? suffix.length : 0;
        merge(indices.slice(start, start + length));
        if (!starts.includes(start)) continue;
        for (let at = 1; at < token.length; at++) {
          const tail = token.slice(at);
          // A suffix at the start, or a middle run: the longest run there inside the token, cut
          // before the token ends by the value's end or by the text after it.
          let common = 0;
          while (common < Math.min(suffix.length, tail.length) && suffix[common] === tail[common]) common++;
          if (common && coversHalf(at, at + common)) merge(indices.slice(start, start + common));
        }
      }
    }
  }
  function merge(offsets: number[]) {
    if (!offsets.length) return;
    const joined = new Set(offsets);
    for (const index of offsets) for (const previous of masked.get(index) ?? []) joined.add(previous);
    for (const index of joined) masked.set(index, joined);
  }
  for (const { value } of [...new Map(source.map((entry) => [entry.value, entry])).values()]) {
    calculate(source.flatMap((entry, offset) => entry.value === value ? [offset] : []), native);
  }
  calculate(source.map((_, index) => index), false);
  for (const offsets of evidenced) merge(offsets);
  const printed = new Set<Set<number>>();
  return source.map(({ character }, index) => {
    const mark = masked.get(index);
    if (!mark) return character;
    if (printed.has(mark)) return '';
    printed.add(mark);
    return maskToken;
  });
}

function rendered(tokens: readonly (string | typeof maskToken)[]) {
  return tokens.map((token) => token === maskToken ? '[REDACTED]' : token).join('');
}

export function reference(pieces: readonly Piece[], protectedValues: readonly string[], tokens: Tokens = {}) {
  return rendered(decisions(pieces, protectedValues, [], tokens));
}

// A string outside the native values (a protocol field the provider writes): whole values and a
// pending prefix only, since rule (4) applies where a native value starts.
export function referenceField(text: string, protectedValues: readonly string[], tokens: Tokens = {}) {
  return rendered(decisions([{ value: 0, text }], protectedValues, [], tokens, false));
}

export function referenceWithEvidence(text: string, copy: string, secrets: readonly string[]) {
  const evidenced: number[][] = [];
  if (copy.startsWith(text)) for (const secret of secrets) {
    for (let from = 0; from < text.length; from++) {
      if (from + secret.length > text.length && copy.slice(from, from + secret.length) === secret) {
        evidenced.push(Array.from({ length: text.length - from }, (_, index) => from + index));
      }
    }
  }
  return rendered(decisions([{ value: 0, text }], secrets, evidenced));
}

export function referenceUnits(values: readonly string[], secrets: readonly string[], tokens: Tokens = {}) {
  const units: string[] = [];
  let literal = '';
  for (const token of decisions(values.map((text, value) => ({ value, text })), secrets, [], tokens)) {
    if (token === maskToken) {
      units.push(...literal, '[REDACTED]');
      literal = '';
    } else literal += token;
  }
  return [...units, ...literal];
}

export function referenceBounded(values: readonly string[], secrets: readonly string[],
  { limit = Infinity, byteLimit = Infinity, trim = false }: { limit?: number; byteLimit?: number; trim?: boolean }, tokens: Tokens = {}) {
  let result = '';
  let prefix = '';
  for (const unit of referenceUnits(values, secrets, tokens)) {
    prefix += unit;
    const canonical = trim ? prefix.trim() : prefix;
    if (canonical.length > limit || Buffer.byteLength(canonical) > byteLimit) break;
    result = canonical;
  }
  return result;
}

export function referenceFields(pieces: readonly FieldPiece[], protectedValues: readonly string[], tokens: Tokens = {}) {
  const result = new Map<FieldPiece['field'], string>();
  for (const field of new Set(pieces.map((piece) => piece.field))) {
    result.set(field, reference(pieces.filter((piece) => piece.field === field), protectedValues, tokens));
  }
  return result;
}

export function partitions(text: string, maximum = 3) {
  const all = [[text]];
  if (maximum >= 2) for (let left = 1; left < text.length; left++) {
    all.push([text.slice(0, left), text.slice(left)]);
    if (maximum >= 3) for (let right = left + 1; right < text.length; right++) {
      all.push([text.slice(0, left), text.slice(left, right), text.slice(right)]);
    }
  }
  return all;
}

export const variants = ['none', 'extends', 'ends inside', 'diverges', 'completes'] as const;
export function nativeCopy(head: string, subject: string, variant: typeof variants[number]) {
  if (variant === 'none') return;
  if (variant === 'extends') return head + ' ordinary';
  if (variant === 'ends inside') return subject.slice(0, -1);
  if (variant === 'diverges') return subject.slice(0, -1) + '! ordinary';
  return subject;
}
