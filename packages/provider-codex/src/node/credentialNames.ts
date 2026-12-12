// ------------------------------------------------------------------------------------------------
//                credentialNames.ts - Which names mark a value as a credential, and which words are auth schemes - Dependencies: streamCredentials
// ------------------------------------------------------------------------------------------------

import { rustTrim } from './rustStrings.js';
import { codexAuthorizationToken, codexMatchedSchemeToken, type CodexSchemeToken } from './streamCredentials.js';

const CREDENTIAL_TERM = /key|token|secret|auth|pass|pwd|cred|cookie|signature|jwt|bearer|dsn/u;
const SYSTEM_VARIABLES = new Set(['PWD', 'OLDPWD', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG']);
/** A location, by an environment name's suffix (`API_KEY_FILE`) or a header's (`X-Api-Key-File`). */
const LOCATION_SUFFIX = /[-_](?:file|path|dir|uri)$/u;

/** HTTP credential names use ASCII case folding, including when they occur in a non-HTTP map. */
export const codexAsciiLower = (text: string) => text.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

export const codexTrimCredential = rustTrim;

/** The trimmed reading removes format characters as well as Unicode whitespace. */
export function codexTrimReading(text: string) {
  const edge = /[\p{White_Space}\p{Cf}]/u;
  let start = 0;
  let end = text.length;
  for (const character of text) {
    if (!edge.test(character)) break;
    start += character.length;
  }
  while (end > start) {
    const width = (text.codePointAt(end - 2) ?? 0) > 0xffff ? 2 : 1;
    if (!edge.test(text.slice(end - width, end))) break;
    end -= width;
  }
  return { start, end };
}

export const codexConfigurationName = (name: string) => SYSTEM_VARIABLES.has(name) || LOCATION_SUFFIX.test(codexAsciiLower(name));
/** Whether a name carries a credential term, whatever else it carries. */
export const codexCredentialTerm = (name: string) => CREDENTIAL_TERM.test(codexAsciiLower(name));
/** A credential term marks a value secret, written literally or filled from the environment, except in configuration names. */
export const codexCredentialName = (name: string) => !codexConfigurationName(name) && codexCredentialTerm(name);

const AUTHORIZATION_HEADERS = new Set(['authorization', 'proxy-authorization']);
/**
 * The genuine HTTP authentication schemes, the one list: the IANA HTTP Authentication Scheme Registry, and
 * the widely deployed `AWS4-HMAC-SHA256` and `Signature`. Any other word, a service's own scheme included, is no
 * genuine scheme.
 */
export const CODEX_GENUINE_SCHEMES = Object.freeze(['Basic', 'Bearer', 'Concealed', 'Digest', 'DPoP', 'GNAP', 'HOBA', 'Mutual',
  'Negotiate', 'OAuth', 'PrivateToken', 'SCRAM-SHA-1', 'SCRAM-SHA-256', 'vapid', 'AWS4-HMAC-SHA256', 'Signature'] as const);
const GENUINE_SCHEMES = new Set<string>(CODEX_GENUINE_SCHEMES.map(codexAsciiLower));
const GENUINE_PAIR = /^([^\p{White_Space}]+)\p{White_Space}+([^\p{White_Space}]+)$/du;
const AUTHORIZATION = /^[^\p{White_Space}]+[ \t]+([^\p{White_Space}]+)$/du;

/** A trimmed value that is a scheme name alone is a public word. */
export const codexSchemeWord = (value: string) => GENUINE_SCHEMES.has(codexAsciiLower(value));

/** The single token following a genuine scheme in the trimmed value. */
export function codexGenuineSchemeToken(value: string): CodexSchemeToken | undefined {
  const match = GENUINE_PAIR.exec(value);
  return match !== null && codexSchemeWord(match[1]!) ? codexMatchedSchemeToken(match, 2) : undefined;
}

/** An `Authorization` or `Proxy-Authorization` header, whose first word HTTP's grammar makes its scheme. */
export const codexAuthorizationHeader = (name: string) => AUTHORIZATION_HEADERS.has(codexAsciiLower(name));

/**
 * Authorization headers teach a token after any first word. Other headers teach one after a genuine scheme
 * under a credential name, or after an exactly spelled single-token scheme before a credential-length token.
 */
export function codexHeaderSchemeToken(name: string, value: string, authorization: boolean): CodexSchemeToken | undefined {
  if (authorization) return codexMatchedSchemeToken(AUTHORIZATION.exec(value));
  return (codexCredentialName(name) ? codexGenuineSchemeToken(value) : undefined) ?? codexAuthorizationToken(value);
}

const CATEGORY_TERM = /region|project|account|org|version|content[-_]?type|user[-_]?agent|trace|span|(?:request|correlation)[-_]?id|^(?:accept(?:-encoding|-language)?|content-(?:encoding|language|length)|b3)$/u;

export function codexWholeHeader(grammar: string, name: string, variable?: string): boolean {
  if (grammar === 'managed-header') return true;
  const category = CATEGORY_TERM.test(codexAsciiLower(name));
  if (grammar === 'redacted-header') return codexCredentialTerm(name) || !category;
  if (grammar === 'filled-header') {
    return (variable !== undefined && codexCredentialName(variable)) || codexCredentialName(name) || (!category && !codexConfigurationName(name));
  }
  return codexCredentialName(name);
}
