// ------------------------------------------------------------------------------------------------
//                credentialNames.ts - What a name says of the value it holds: credential terms, the header rule, a scheme's token - Dependencies: authSchemes
// ------------------------------------------------------------------------------------------------

import { OPENCODE_AUTHORIZATION_SCHEMES, OPENCODE_DISTINCT_SCHEMES } from './authSchemes.js';
import { OPENCODE_REFERENCE } from './configurationDocuments.js';

/**
 * A credential term: a header, MCP environment key or variable named with one can carry a secret
 * (`x-goog-api-key`, `PRIVATE-TOKEN`, `X-Project-Passphrase`, `x-project-pwd`, `X-Account-Cookie`, `X-Upstream-Jwt`,
 * `SENTRY_DSN`), whatever else its name says.
 */
// JavaScript's Unicode ignore-case flag also admits non-ASCII letters such as Kelvin sign.
const CREDENTIAL_TERM = /key|token|secret|auth|pass|pwd|cred|cookie|signature|jwt|bearer|dsn/i;
/**
 * A header name that names configuration by category, anywhere in it and in any spelling: a region, project, account,
 * organization, version (`anthropic-version`, `api-version`), content type, user agent, trace or span
 * (`x-datadog-trace-id`, `traceparent`, B3's `b3`) or request id.
 */
const CONFIGURATION_HEADER = /region|project|account|organi[sz]ation|(?:^|_)org(?:$|_)|version|content_?type|user_?agent|trace|span|request_?id|(?:^|_)b3(?:$|_)/i;
/**
 * The fewest characters a value protected only by inference from its name (a credential term, which matches inside
 * longer words such as `X-Bypass-Cache`, or failing closed) must have to be a credential, so a flag such as `1`, `on`
 * or `gold` is never masked in ordinary text. A value OpenCode marks or documents as a secret, and one the application
 * declares, is protected at any length.
 */
export const OPENCODE_INFERRED_MINIMUM = 8;

/** Whether a header, MCP environment key, query parameter or variable name carries a credential term (`X-Api-Key`, `PRIVATE-TOKEN`). */
export const openCodeCredentialTerm = (name: string): boolean => CREDENTIAL_TERM.test(name);

/** Normalize category boundaries while keeping the original name for credential terms and exact system names. */
const categoryName = (name: string) => name.replace(/([A-Z])([A-Z][a-z])/gu, '$1_$2')
  .replace(/([a-z0-9])([A-Z])/gu, '$1_$2').replace(/[-.\s]/gu, '_').replace(/[a-z]/g, (letter) => letter.toUpperCase());
const LOCATION = /(?:^|_)(?:URL|URI|ENDPOINT|HOST|FILE|PATH|DIR|DIRECTORY)$/u;
export const openCodeLocationName = (name: string): boolean => LOCATION.test(categoryName(name));
/** Whether a name is credential-named for the scheme branches: a credential term, and not a location (`KEY_FILE` is not). */
export const openCodeCredentialNamed = (name: string): boolean => openCodeCredentialTerm(name) && !openCodeLocationName(name);

/**
 * A variable that says where, which, how or as whom rather than holding a secret: an account, gateway, tenant, product
 * or project id, a region or location, a project, profile, role, session or resource name, an endpoint, a file's path,
 * a home or directory, a user, a model, a version, a port, a mode or level, an expiry, a scope or a switch. OpenCode's
 * catalog names its sign-in variables without marking which hold a secret, and a configuration file can substitute any
 * variable, so each is judged by its meaning (`providers.md`); OpenCode's own Cloudflare plugin asks for the gateway
 * and account ids as plain strings (`e.g. my-gateway`), and Google's application credentials are a key file's path.
 * An access key's id is half of the key.
 */
const CONFIGURATION_VARIABLE = /(?:^|_)(?:ID|REGION|LOCATION|PROJECT|PROFILE|ARN|NAME|URL|URI|ENDPOINT|HOST|FILE|PATH|HOME|DIR|DIRECTORY|USER|USERNAME|MODEL|VERSION|PORT|MODE|LEVEL|EXPIRATION|SCOPE|DISABLED|ENABLED)$/u;
/**
 * A variable that says where a credential is or when it lapses (a file, a path, a directory, a URI, an endpoint, an
 * expiry, a scope): never the credential, whatever it names (`AWS_WEB_IDENTITY_TOKEN_FILE`, `SSH_KEY_PATH`,
 * `AWS_CREDENTIAL_EXPIRATION`).
 */
const CREDENTIAL_LIFETIME = /(?:^|_)(?:EXPIRATION|SCOPE)$/u;
const PATH_VARIABLES = new Set(['GOOGLE_APPLICATION_CREDENTIALS']);
/**
 * The process's own variables, a directory, a user, a shell, a search path or a locale: configuration whatever a term in
 * their name says (`PWD` is not a password), so `{env:PWD}` in a `command` or `cwd` never masks the working directory.
 */
const PROCESS_VARIABLES = new Set(['PWD', 'OLDPWD', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PATH', 'TMPDIR', 'LANG']);

/**
 * What a name says, where OpenCode describes nothing more, by the one classifier every rule uses (a sign-in variable, either side
 * of a map entry, a file's name). The process's own variables and a credential's location or expiry are configuration; a
 * credential term otherwise wins over every other category (`AWS_ACCESS_KEY_ID`, `FOO_SECRET_NAME`); a name that says where,
 * which or as whom is configuration; anything else is unclassified, which fails closed.
 */
export function openCodeNameClass(name: string, kind: 'environment' | 'field' = 'environment'): 'credential' | 'configuration' | 'unclassified' {
  if (kind === 'environment' && (PATH_VARIABLES.has(name) || PROCESS_VARIABLES.has(name))) return 'configuration';
  const category = categoryName(name);
  if (LOCATION.test(category)) return 'configuration';
  if (openCodeCredentialTerm(name)) return CREDENTIAL_LIFETIME.test(category) ? 'configuration' : 'credential';
  return CONFIGURATION_VARIABLE.test(category) ? 'configuration' : 'unclassified';
}

/**
 * Whether a request header can carry a secret. OpenCode's configuration says nothing of what a header holds, so this
 * fails closed: every header is one, unless its name names configuration by category, and always when it carries a
 * credential term.
 */
export const openCodeSecretHeader = (name: string): boolean =>
  !openCodeLocationName(name) && (openCodeCredentialTerm(name) || !CONFIGURATION_HEADER.test(categoryName(name)));

/** Whether `value`, a credential only by what its header, key or variable is named, is long enough to be one. */
export const openCodeInferredCredential = (value: string): boolean => [...value].length >= OPENCODE_INFERRED_MINIMUM;

/** A single-token scheme as registered, and one token of 16 characters or more. */
const DISTINCT = new RegExp(`^(?:${OPENCODE_DISTINCT_SCHEMES})$`, 'u');
const AUTHORIZATION_HEADER = /^(?:proxy-)?authorization$/i;
const HTTP_SCHEME = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;
const SCHEME_VALUE = /^(\S+)\s+(\S+)$/du;

type OpenCodeCredentialPart = Readonly<{ value: string; start: number }>;
export type OpenCodeTokenRange = readonly [start: number, end: number];
type SchemeSplit = Readonly<{ token: OpenCodeCredentialPart; minimum: number; acceptsPrefix: boolean }>;

function schemeSplit(name: string, value: string, credentialNamed: boolean, http = true, literalPadding = false): SchemeSplit | undefined {
  const trimmed = literalPadding ? value : value.trim();
  const match = SCHEME_VALUE.exec(trimmed);
  const range = match?.indices?.[2];
  if (!range) return undefined;
  const [, word, token] = match;
  if (word === undefined || token === undefined) return undefined;
  const authorization = http && AUTHORIZATION_HEADER.test(name);
  const atFloor = authorization ? HTTP_SCHEME.test(word) : credentialNamed && openCodeSchemeName(word);
  if (!atFloor && !DISTINCT.test(word)) return undefined;
  return {
    token: { value: token, start: (literalPadding ? 0 : value.length - value.trimStart().length) + range[0] },
    minimum: atFloor ? OPENCODE_INFERRED_MINIMUM : 16,
    acceptsPrefix: authorization ? openCodeAuthorizationScheme(word) : atFloor || [...token].length >= 16,
  };
}

function schemeToken(split: SchemeSplit | undefined, syntax?: string): (OpenCodeCredentialPart & Readonly<{ minimum: number }>) | undefined {
  if (!split) return undefined;
  const token = syntax?.slice(split.token.start, split.token.start + split.token.value.length);
  const length = token === undefined ? [...split.token.value].length : openCodeConfiguredLength(token);
  if (length < split.minimum || (token !== undefined && openCodeReferenceSyntax(token))) return undefined;
  return { ...split.token, minimum: split.minimum === 16 ? 1 : split.minimum };
}

/** Whether this entry's scheme branch learns a token, at the floor or at single-token length. */
export function openCodeSchemeToken(name: string, value: string, credentialNamed = openCodeCredentialNamed(name), http = true,
  raw = false): OpenCodeCredentialPart | undefined {
  return schemeToken(schemeSplit(name, value, credentialNamed, http), raw ? undefined : value);
}

/** A scalar already admitted as a credential keeps the scheme position even below the token's standalone floor. */
function scalarScheme(value: string, minimum: number, syntax: string | undefined, literalPadding: boolean): SchemeSplit | undefined {
  const split = schemeSplit('', value, true, false, literalPadding);
  if (!split?.acceptsPrefix) return undefined;
  if (split.minimum === 16 && !schemeToken(split, syntax)) return undefined;
  return { ...split, minimum: split.minimum === 16 ? 1 : minimum };
}

const SCHEME_NAME = new RegExp(`^(?:${OPENCODE_AUTHORIZATION_SCHEMES})$`, 'i');
const PUBLIC_SCHEME = new RegExp(`^(?:${OPENCODE_AUTHORIZATION_SCHEMES}|${OPENCODE_DISTINCT_SCHEMES})$`, 'i');
const PADDING_CHARACTER = /[\s\p{White_Space}\p{Cf}]/u;
const READING_PADDING = new RegExp(`^${PADDING_CHARACTER.source}+|(?<!${PADDING_CHARACTER.source})${PADDING_CHARACTER.source}+$`, 'gu');
/** Whether a value, trimmed, is exactly a genuine scheme's name (`Bearer`, `Negotiate`, any case): public, never a credential. */
export const openCodeSchemeName = (value: string): boolean => SCHEME_NAME.test(value.trim());

/** Output readings ignore surrounding Unicode and JavaScript whitespace and Unicode format characters. */
export const openCodeTrimCredential = (value: string): string => value.replace(READING_PADDING, '');

/** Blank values and public scheme words are ordinary text in every reading. */
export function openCodePrivateCredential(value: string): boolean {
  const trimmed = openCodeTrimCredential(value);
  return trimmed !== '' && !PUBLIC_SCHEME.test(trimmed);
}

/** Whether a header is `Authorization` or `Proxy-Authorization`, in any case. */
export const openCodeAuthorizationHeader = (name: string): boolean => AUTHORIZATION_HEADER.test(name);
/**
 * Whether `word`, first in an `Authorization` or `Proxy-Authorization` value, is its scheme: a genuine scheme's name at
 * any length (`Negotiate`, `SCRAM-SHA-256`), or any other word shorter than `OPENCODE_INFERRED_MINIMUM` (Discord's
 * `Bot`). One at the floor or longer may be a raw token, so it is never a scheme (`SharedKey ${KEY}` masks whole).
 */
export const openCodeAuthorizationScheme = (word: string): boolean =>
  openCodeSchemeName(word) || (HTTP_SCHEME.test(word) && !openCodeInferredCredential(word));

const REFERENCE_UNIT = /\$\{(?:env\.)?([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-=?+])|\})|\$[A-Z_][A-Z0-9_]*|\}/gu;
type ReferenceDefault = OpenCodeCredentialPart & Readonly<{ name: string }>;

/** The literal characters and default positions within configured shell references passed through by OpenCode. */
function configuredText(text: string): Readonly<{ literal: string; defaults: readonly ReferenceDefault[] }> {
  const openings: { name: string; start: number }[] = [];
  const defaults: ReferenceDefault[] = [];
  let literal = '';
  let end = 0;
  for (const match of text.matchAll(REFERENCE_UNIT)) {
    literal += text.slice(end, match.index);
    end = match.index + match[0].length;
    if (match[2]) openings.push({ name: match[1]!, start: end });
    else if (match[0] === '}') {
      const opening = openings.pop();
      if (!opening) literal += '}';
      else if (opening.start < match.index) {
        defaults.push({ ...opening, value: text.slice(opening.start, match.index) });
      }
    }
  }
  return { literal: openings.length === 0 ? literal + text.slice(end) : text, defaults };
}

/** Only configured reference syntax, optionally after a genuine scheme or a short HTTP scheme, contributes no value. */
export function openCodeReferenceSyntax(syntax: string, header?: string, effective = syntax): boolean {
  const trimmed = syntax.trim();
  if (!configuredText(trimmed).literal.trim() && trimmed !== '') return true;
  const match = /^(\S+)\s+(\S[\s\S]*)$/du.exec(effective.trim());
  const rest = match?.indices?.[2];
  if (!match || !rest) return false;
  const word = match[1]!;
  if (!openCodeSchemeName(word) && !(header !== undefined && AUTHORIZATION_HEADER.test(header) && openCodeAuthorizationScheme(word))) return false;
  const start = effective.length - effective.trimStart().length;
  return !configuredText(syntax.slice(start + rest[0], start + rest[1])).literal.trim();
}

/** An HTTP first word long enough to be a credential is also admitted on its own. */
function openCodeHeaderLiteral(header: string, value: string, syntax?: string): OpenCodeCredentialPart | undefined {
  const trimmed = value.trimStart();
  const [, word] = /^(\S+)\s+\S/u.exec(trimmed) ?? [];
  if (word === undefined || !AUTHORIZATION_HEADER.test(header) || openCodeAuthorizationScheme(word)) return undefined;
  const start = value.length - trimmed.length;
  const literal = syntax === undefined ? word : configuredText(syntax.slice(start, start + word.length)).literal;
  return openCodeInferredCredential(literal) ? { value: word, start } : undefined;
}

export const openCodeConfiguredLength = (value: string): number => [...configuredText(value).literal].length;
export const openCodeReferenceDefaults = (value: string): readonly ReferenceDefault[] => configuredText(value).defaults;

/** Entry spelling, with offsets from its decoded text to the source spelling. */
export type OpenCodeCredentialSpelling = Readonly<{
  text: string;
  offsets: readonly number[];
  /** A consumer encoding exists only for the exact value it encodes. */
  exactOnly?: true;
}>;

/** Admission rules for a position in a native configuration map. */
export type OpenCodeCredentialEntry = Readonly<{ name: string; mode: 'entry' | 'template';
  credentialNamed: boolean; whole: boolean; authorization?: boolean; headerRules?: boolean }>;

// Honeycomb sends its API key as x-honeycomb-team in OTLP headers.
const DOCUMENTED_CREDENTIAL_HEADERS = new Set(['x-honeycomb-team']);

export const openCodeHeaderEntry = (name: string): OpenCodeCredentialEntry =>
  ({ name, mode: 'entry', credentialNamed: openCodeCredentialNamed(name),
    whole: openCodeCredentialNamed(name) || DOCUMENTED_CREDENTIAL_HEADERS.has(name.toLowerCase()) });

type CredentialClaim = OpenCodeCredentialPart & Readonly<{ minimum: number; tokenRange?: OpenCodeTokenRange }>;

/** The credentials the entry teaches, each with its exact span and, for a scheme value, its token's position. */
function entryClaims({ name, mode, credentialNamed, whole, authorization = true, headerRules = true }: OpenCodeCredentialEntry,
  value: string, wholeMinimum: number, syntax: string | undefined, literalPadding: boolean): readonly CredentialClaim[] {
  const split = schemeSplit(name, value, credentialNamed, authorization, literalPadding);
  const token = schemeToken(split, syntax);
  const admittedToken = token && (mode !== 'template' || !token.value.match(OPENCODE_REFERENCE)) ? token : undefined;
  const length = syntax === undefined ? [...value].length : openCodeConfiguredLength(syntax);
  const complete = mode === 'entry' && whole && (!headerRules || openCodeSecretHeader(name)) && length >= wholeMinimum;
  const first = complete && authorization ? openCodeHeaderLiteral(name, value, syntax) : undefined;
  const tokenRange: OpenCodeTokenRange | undefined = split?.acceptsPrefix && (split.minimum !== 16 || token !== undefined)
    ? [split.token.start, split.token.start + split.token.value.length] : undefined;
  return [
    ...admittedToken ? [admittedToken] : [],
    ...complete ? [{ value, start: 0, minimum: wholeMinimum, tokenRange }] : [],
    ...first ? [{ ...first, minimum: OPENCODE_INFERRED_MINIMUM }] : [],
  ];
}

/** Classify a decoded value at its effective position. All spellings consume these same span claims. */
export function openCodeCredentialClaims(value: string, minimum: number, declared: boolean, entry?: OpenCodeCredentialEntry,
  syntax?: string, literalPadding = false): readonly CredentialClaim[] {
  const header = entry && entry.authorization !== false ? entry.name : undefined;
  if (!openCodePrivateCredential(value)
    || (!declared && syntax !== undefined && openCodeReferenceSyntax(syntax, header, value))) return [];
  const parts: readonly CredentialClaim[] = entry ? entryClaims(entry, value, minimum, syntax, literalPadding)
    : (syntax === undefined ? [...value].length : openCodeConfiguredLength(syntax)) >= minimum ? [{ value, start: 0, minimum }] : [];
  const http = header !== undefined && openCodeAuthorizationHeader(header);
  return parts.flatMap((part): CredentialClaim[] => {
    if (!openCodePrivateCredential(part.value)) return [];
    if (part.tokenRange || http) return [part];
    const partSyntax = syntax?.slice(part.start, part.start + part.value.length);
    const scheme = scalarScheme(part.value, part.minimum, partSyntax, literalPadding);
    if (!scheme) return [part];
    const { token } = scheme;
    const tokenRange = [token.start, token.start + token.value.length] as const;
    const standalone = schemeToken(scheme, partSyntax);
    return [{ ...part, tokenRange }, ...(standalone && openCodePrivateCredential(standalone.value)
      ? [{ ...standalone, start: part.start + standalone.start }] : [])];
  });
}

/** With provenance pending, protect the spans both grammars admit and only the token ranges they agree on. */
export function openCodeCommonCredentialClaims(value: string, minimum: number, entry?: OpenCodeCredentialEntry, literalPadding = false) {
  const raw = openCodeCredentialClaims(value, minimum, false, entry, undefined, literalPadding);
  if (!value.includes('$')) return raw;
  const configured = openCodeCredentialClaims(value, minimum, false, entry, value, literalPadding);
  return raw.flatMap((part) => {
    const shared = configured.find(({ start, value }) => start === part.start && value === part.value);
    if (!shared) return [];
    const range = part.tokenRange?.[0] === shared.tokenRange?.[0] && part.tokenRange?.[1] === shared.tokenRange?.[1] ? part.tokenRange : null;
    return [{ ...part, tokenRange: range }];
  });
}
