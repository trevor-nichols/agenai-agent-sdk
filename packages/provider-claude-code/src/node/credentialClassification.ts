import { AUTHORIZATION_HEADER, claudeCodeNameKind, hasCredentialText, isCredentialKind, schemeParts } from './credentialGrammar.js';
import { CREDENTIAL_LENGTH, atFloor, claudeCodeValueRules } from './credentialReferences.js';

export interface CredentialMatch {
  readonly start: number;
  readonly end: number;
  readonly token?: Readonly<{ start: number; end: number }>;
}

type NameKind = ReturnType<typeof claudeCodeNameKind>;
interface EntryRule {
  readonly name: string;
  readonly kind: NameKind;
  readonly header: boolean;
  readonly filled: boolean;
  readonly splitWords?: boolean;
  readonly keepPadding: boolean;
}

export const qualifiesCredential = (value: string, syntax?: string) =>
  hasCredentialText(value) && (syntax === undefined ? value.length >= CREDENTIAL_LENGTH : atFloor(syntax));

function classifyValue(text: string, syntax: string | undefined, rule: EntryRule) {
  const found: CredentialMatch[] = [];
  const value = text.trim();
  if (!hasCredentialText(text)) return { found, scheme: undefined, token: undefined };
  const start = text.length - text.trimStart().length;
  const end = start + value.length;
  const literal = syntax?.slice(start, end);
  const named = isCredentialKind(rule.kind);
  const parts = schemeParts(rule.name, value, named, rule.header, literal);
  const scheme = parts?.[0];
  const tokenStart = parts ? end - parts[1].length : end;
  const tokenSyntax = syntax?.slice(tokenStart, end);
  if (literal !== undefined && (claudeCodeValueRules(value, literal).referenceOnly
    || (parts && claudeCodeValueRules(parts[1], tokenSyntax).referenceOnly))) return { found, scheme, token: undefined };

  const token = parts ? { start: tokenStart, end } : undefined;
  const independent = parts && qualifiesCredential(parts[1], tokenSyntax) ? token : undefined;
  const trimsValue = rule.header && rule.kind !== 'documented' && !rule.keepPadding;
  const whole = (named || (!parts && rule.filled && rule.kind === 'unknown'))
    && (rule.kind === 'documented' || qualifiesCredential(trimsValue ? value : text, trimsValue ? literal : syntax));
  if (rule.header && rule.kind !== 'documented' && independent) found.push(independent);
  if (whole) found.push({
    start: trimsValue ? start : 0,
    end: trimsValue ? end : text.length,
    ...(token ? { token } : {}),
  });
  if ((!rule.header || rule.kind === 'documented') && independent) found.push(independent);

  if (rule.header && AUTHORIZATION_HEADER.test(rule.name)) {
    if (!parts && whole) {
      const pair = /^(\S+)\s+(\S[\s\S]*)$/du.exec(value);
      if (pair?.indices) {
        const first = pair[1]!;
        const rest = pair[2]!;
        const restStart = start + pair.indices[2]![0];
        const firstSyntax = syntax?.slice(start, start + first.length);
        const restSyntax = syntax?.slice(restStart, end);
        const reference = firstSyntax !== undefined && claudeCodeValueRules(first, firstSyntax).referenceOnly;
        if (reference || qualifiesCredential(first, firstSyntax)) {
          if (!reference) found.push({ start, end: start + first.length });
          if (qualifiesCredential(rest, restSyntax) && (restSyntax === undefined || !claudeCodeValueRules(rest, restSyntax).referenceOnly)) {
            found.push({ start: restStart, end });
          }
        }
      }
    }
    if (rule.splitWords) for (const match of [...value.matchAll(/\S+/gu)].slice(1)) {
      const word = match[0];
      const from = start + match.index;
      const configured = syntax?.slice(from, from + word.length);
      if (qualifiesCredential(word, configured) && (configured === undefined || !claudeCodeValueRules(word, configured).referenceOnly)) {
        found.push({ start: from, end: from + word.length });
      }
    }
  }
  return { found, scheme, token };
}

const shift = (match: CredentialMatch, offset: number): CredentialMatch => ({
  start: match.start + offset,
  end: match.end + offset,
  ...(match.token ? { token: { start: match.token.start + offset, end: match.token.end + offset } } : {}),
});

/** Configured defaults are literal candidates. Judge each interval once by its position and all of its variable names. */
export function classifyCredentialEntry(name: string, text: string, syntax: string | undefined, header: boolean, filled: boolean, splitWords = false, keepPadding = false) {
  const rule = { name, kind: claudeCodeNameKind(name), header, filled, splitWords, keepPadding };
  const { found, scheme, token } = classifyValue(text, syntax, rule);
  if (syntax === undefined) return { found, scheme, token, kind: rule.kind };
  const defaults = new Map<number, { found: CredentialMatch[]; extra: boolean; length: number }>();
  for (const word of claudeCodeValueRules(text, syntax).words) {
    const { fallback, start } = word;
    const result = defaults.get(start) ?? { found: classifyValue(fallback, word.syntax, rule).found, extra: false, length: fallback.length };
    const kind = claudeCodeNameKind(word.name);
    if (hasCredentialText(fallback) && (kind === 'documented' || (kind === 'credential' && atFloor(word.syntax)))
      && !result.found.some((match) => match.start === 0 && match.end === fallback.length)) result.extra = true;
    defaults.set(start, result);
  }
  for (const [start, result] of defaults) {
    found.push(...result.found.map((match) => shift(match, start)));
    if (result.extra) found.push({ start, end: start + result.length });
  }
  return { found, scheme, token, kind: rule.kind };
}
