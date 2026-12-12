import { AUTHORIZATION_SCHEME, GENUINE_SCHEME, GENUINE_SCHEMES, atFloor } from './credentialReferences.js';
import { CLAUDE_CODE_SIGN_IN_VARIABLES } from './credentialSources.js';

export const AUTHORIZATION_HEADER = /^\s*(?:proxy-)?authorization\s*$/i;
/** A genuine scheme's name alone is public text, never a secret whatever names it (`TOKEN_TYPE=Bearer` masks nothing). */
const PUBLIC_SCHEME_WORD = new RegExp(`^(?:${GENUINE_SCHEMES})$`, 'i');
const PADDING = /^[\s\p{White_Space}\p{Cf}]+|[\s\p{White_Space}\p{Cf}]+$/gu;
export const trimCredential = (value: string): string => value.replace(PADDING, '');
export function hasCredentialText(value: string): boolean {
  const text = trimCredential(value);
  return text !== '' && !PUBLIC_SCHEME_WORD.test(text);
}

/** Additional readings and their start in the exact value, with the same admission. */
export function credentialReadings(value: string): { text: string; offset: number }[] {
  const trimmed = trimCredential(value);
  const withoutTerminator = value.replace(/(?:\r\n|\n|\r)$/u, '');
  const candidates = [{ text: trimmed, offset: value.indexOf(trimmed) }, { text: withoutTerminator, offset: 0 }];
  return candidates.filter(({ text }, index) => text !== value && hasCredentialText(text)
    && (index === 0 || text !== trimmed));
}
/** The single-token schemes retain their registered spelling and minimum length under every name. */
const SCHEME_TOKEN_LENGTH = 16;
const REGISTERED_SCHEME = /^\s*(Bearer|Basic|Token|ApiKey|Api-Key|Api-Token|DPoP)\s+(\S+)\s*$/u;

/**
 * An auth scheme and the token after it. Authorization accepts a genuine scheme or a short first word. Under a name
 * holding a credential term, any genuine scheme matches in any case. Other names require the registered spelling of a single-token
 * scheme and a token of at least 16 characters.
 */
export function schemeParts(name: string, value: string, credential = isCredentialKind(claudeCodeNameKind(name)), header = true, syntax?: string): readonly [scheme: string, token: string] | undefined {
  const http = header && AUTHORIZATION_HEADER.test(name);
  const grammar = http ? AUTHORIZATION_SCHEME : credential ? GENUINE_SCHEME : undefined;
  const registered = http ? undefined : REGISTERED_SCHEME.exec(value);
  const end = value.trimEnd().length;
  const token = registered?.[2];
  const singleToken = token && (syntax === undefined ? token.length >= SCHEME_TOKEN_LENGTH
    : atFloor(syntax.slice(end - token.length, end), SCHEME_TOKEN_LENGTH));
  const found = grammar?.exec(value) ?? (singleToken ? registered : undefined);
  return found ? [found[1]!, found[2]!] : undefined;
}
export const isCredentialKind = (kind: ReturnType<typeof claudeCodeNameKind>) => kind === 'documented' || kind === 'credential';
/** A header name holding one of these terms is a secret's, whatever else it holds (a category term never outweighs it). */
const CREDENTIAL_TERM = /key|token|secret|auth|pass|pwd|cred|cookie|signature|jwt|bearer|dsn/i;
/** Category terms that mark identifiers and configuration, matched anywhere in the name with separators ignored. */
const CATEGORY_TERM = /region|project|account|org|version|contenttype|useragent|trace|span|requestid/i;
/** A location (`SSH_KEY_PATH`, `CLAUDE_CONFIG_DIR`, `JAVA_HOME`, a `X-Key-File` header): configuration, whatever term it also holds, unless Claude marks it secret. */
const LOCATION_SUFFIX = /(?:^|[_-])(?:FILE|PATH|DIR|URI|HOME)$/u;
/** The process's own configuration variables (`PWD` among them, though `pwd` is a credential term). */
const CONFIGURATION_NAMES = new Set(['PWD', 'OLDPWD', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG', 'LANGUAGE', 'TERM',
  'TZ', 'TMP', 'TEMP', 'EDITOR', 'VISUAL', 'PAGER', 'HOSTNAME']);
/** What a variable or map key names: a documented credential, a credential term, a category or configuration name, or none of these. */
export function claudeCodeNameKind(name: string): 'documented' | 'credential' | 'ordinary' | 'unknown' {
  if ((CLAUDE_CODE_SIGN_IN_VARIABLES as readonly string[]).includes(name)) return 'documented';
  const upper = name.replace(/[a-z]/gu, (letter) => letter.toUpperCase());
  if (CONFIGURATION_NAMES.has(upper) || upper.startsWith('LC_') || LOCATION_SUFFIX.test(upper)) return 'ordinary';
  if (CREDENTIAL_TERM.test(name)) return 'credential';
  return CATEGORY_TERM.test(name.replace(/[\s._-]/gu, '')) ? 'ordinary' : 'unknown';
}

