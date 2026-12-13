/** Genuine authentication schemes (IANA's registry, AWS4-HMAC-SHA256 and Signature), compared in ASCII case. */
export const GENUINE_SCHEMES = 'Basic|Bearer|Concealed|Digest|DPoP|GNAP|HOBA|Mutual|Negotiate|OAuth|PrivateToken|SCRAM-SHA-1|SCRAM-SHA-256|vapid|AWS4-HMAC-SHA256|Signature';
/**
 * In `Authorization` and `Proxy-Authorization` the first word is the scheme when it is a genuine scheme's name or shorter than the
 * credential floor of 8 (`Bot`): a longer one (`SharedKey`, a literal key) may itself be a credential, so it is no scheme prefix,
 * the value is protected whole, and the word is learned on its own.
 */
// Non-Unicode /i keeps non-ASCII lookalikes out of the ASCII scheme names. \s still uses ECMAScript whitespace.
export const AUTHORIZATION_SCHEME = new RegExp(`^\\s*(${GENUINE_SCHEMES}|\\S{1,7})\\s+(\\S(?:.*\\S)?)\\s*$`, 'is');
export const GENUINE_SCHEME = new RegExp(`^\\s*(${GENUINE_SCHEMES})\\s+(\\S(?:.*\\S)?)\\s*$`, 'is');
/**
 * Reference syntax (expansion.ts): Claude Code's `${NAME}` and `${NAME:-default}`, the shell's other forms Claude leaves as written
 * (`${NAME-word}`, `${NAME:=word}`, `${NAME:?word}`, `${NAME:+word}` and their colonless forms), the hook expander's bare `$NAME` for an
 * upper-case environment-variable name only, and the `${env.NAME}` other harnesses write, which Claude never expands.
 */
type Word = Readonly<{ name: string; fallback: string; syntax: string; start: number }>;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/u;
const UPPER_NAME = /^[A-Z_][A-Z0-9_]*/u;

/**
 * The reference syntax in `text`, read with nesting: each reference's span, and each non-empty word (a default, an alternate, a message)
 * with the names it belongs to, a word inside a nested reference under every enclosing name. A word that is itself only reference syntax
 * contributes its own words, never itself.
 */
function references(text: string, enclosing: readonly string[] = [], syntax = text, offset = 0): Readonly<{ spans: (readonly [number, number])[]; words: Word[]; literal: string }> {
  const spans: (readonly [number, number])[] = [];
  const words: Word[] = [];
  const defaults = new Map<number, string>();
  for (let at = syntax.indexOf('$'); at >= 0 && at < text.length; at = syntax.indexOf('$', at + 1)) {
    if (text[at + 1] !== '{') {
      const bare = UPPER_NAME.exec(text.slice(at + 1))?.[0];
      if (bare) { spans.push([at, at + 1 + bare.length]); at += bare.length; }
      continue;
    }
    const env = /^env\.[A-Za-z_][A-Za-z0-9_]*\}/u.exec(text.slice(at + 2))?.[0];
    if (env) { spans.push([at, at + 2 + env.length]); at += 1 + env.length; continue; }
    const name = NAME.exec(text.slice(at + 2))?.[0];
    if (!name) continue;
    let cursor = at + 2 + name.length;
    if (text[cursor] === '}') { spans.push([at, cursor + 1]); at = cursor; continue; }
    const operator = /^:?[-=?+]/u.exec(text.slice(cursor))?.[0];
    if (!operator) continue;
    cursor += operator.length;
    // The word runs to the brace that closes this reference, nested references included.
    let depth = 1;
    let end = cursor;
    for (; end < text.length && depth > 0; end += 1) {
      if (text.startsWith('${', end)) { depth += 1; end += 1; } else if (text[end] === '}') depth -= 1;
    }
    if (depth > 0) continue;
    const word = text.slice(cursor, end - 1);
    const names = [...enclosing, name];
    const wordSyntax = syntax.slice(cursor, end - 1);
    const inner = references(word, names, wordSyntax, offset + cursor);
    words.push(...inner.words);
    defaults.set(at, inner.literal);
    if (word.trim() && !referenceOnly(word, inner.spans)) words.push(...names.map((owner) => ({ name: owner, fallback: word, syntax: wordSyntax, start: offset + cursor })));
    spans.push([at, end]);
    at = end - 1;
  }
  const literal: string[] = [];
  let from = 0;
  for (const [start, end] of spans) {
    literal.push(syntax.slice(from, start).trim(), defaults.get(start) ?? '');
    from = end;
  }
  return { spans, words, literal: literal.join('') + syntax.slice(from).trim() };
}

const referenceOnly = (text: string, spans: readonly (readonly [number, number])[]) => spans.length > 0
  && spans.reduceRight((left, [start, end]) => left.slice(0, start) + left.slice(end), text).trim() === '';

/**
 * The value rules, in the one place every learning path reads them: whether `text` is only reference syntax Claude used as written
 * (after a genuine scheme's word, if any), which is no secret whatever its name, and every non-empty word inside its references (a
 * default, an alternate, a message, nested ones included), each a literal of its own wherever it appears. Any other text keeps its whole
 * value's protection under its entry's rules. A `$` before anything but an upper-case name stays literal text: a password may begin with
 * `$`.
 */
export function claudeCodeValueRules(text: string, syntax = text): Readonly<{ referenceOnly: boolean; words: readonly Word[] }> {
  const token = GENUINE_SCHEME.exec(text)?.[2] ?? text;
  const start = token === text ? 0 : text.trimEnd().length - token.length;
  const found = references(text, [], syntax);
  const tail = start === 0 ? found : references(token, [], syntax.slice(start, start + token.length));
  return { referenceOnly: referenceOnly(token, tail.spans), words: found.words };
}

/** The words of `text` when it is only reference syntax Claude used as written; undefined for any other text (`claudeCodeValueRules`). */
export function unexpanded(text: string, syntax = text): readonly Word[] | undefined {
  const rules = claudeCodeValueRules(text, syntax);
  return rules.referenceOnly ? rules.words : undefined;
}

/**
 * The literal text the credential floor counts: a reference's spelling is none, nor the whitespace beside it, while the words inside it
 * (a default, an alternate, a message) are text the file wrote (`${A} ${B}` holds none; `${SCHEME} abc` three characters;
 * `fake-${SUFFIX:-store-default}` all but the reference's syntax).
 */
export const CREDENTIAL_LENGTH = 8;
export function atFloor(syntax: string, minimum = CREDENTIAL_LENGTH): boolean {
  const { spans, literal } = references(syntax);
  return (spans.length ? literal.length : syntax.length) >= minimum;
}
