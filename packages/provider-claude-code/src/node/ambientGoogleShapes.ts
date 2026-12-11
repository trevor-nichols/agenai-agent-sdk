// ------------------------------------------------------------------------------------------------
//                ambientGoogleShapes.ts - Google credential fields that are not strings, as google-auth-library's consumers take them
// ------------------------------------------------------------------------------------------------
// Some consumers convert a non-string field before sending it (a template, `URLSearchParams`, `Headers`,
// `URL`), and two accept a structure in place of a string: the service-account signer passes any object
// to `Sign.sign` as a key input, and `Headers` takes an array of name and value pairs. The release
// manifests (tests/support/releases/*/ambient-stores.json) still name ambientGoogle.ts, which calls these.

import { ambientJsonSecrets, ambientKeyFile, jsString, type AmbientJson, type ClaudeCodeLockedKey } from './ambientReader.js';
import { credentialFieldSpelling } from './credentialSpellings.js';
import type { ClaudeCodeLearnedValue } from './credentialVariables.js';

/** A field the consumer sends only when it is truthy. */
export const truthyString = (value: unknown) => (value ? jsString(value) : undefined);
/** A field the consumer sends whenever it is present, `null` included. */
export const presentString = (value: unknown) => (value === undefined ? undefined : jsString(value));

/** The JWK members that carry private key material: RSA's, EC's and OKP's `d`, and AKP's `priv`. */
const JWK_PRIVATE_MEMBERS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'priv'] as const;

/**
 * An object `private_key`, which the bundled jwa signer passes to `Sign.sign` as a key input: its `key` (a PEM or DER string, or a JWK),
 * the `passphrase` that opens an encrypted PEM, and JWK private members. Bun's native signer cannot be read from the binary, so every
 * object is read as each documented input would use it, a bare JWK included. An array names none of these members.
 */
export function serviceAccountKeyInput(input: AmbientJson | undefined, locked?: ClaudeCodeLockedKey): ClaudeCodeLearnedValue[] {
  if (!input) return [];
  const passphrase = typeof input.passphrase === 'string' ? input.passphrase : undefined;
  const jwk = input.key && typeof input.key === 'object' && !Array.isArray(input.key) ? input.key : undefined;
  return [
    ...(typeof input.key === 'string' ? ambientKeyFile('google.privateKey', input.key, passphrase, locked, credentialFieldSpelling(input, 'key')) : []),
    ...ambientJsonSecrets('google.privateKey', input, 'passphrase'),
    ...[input, jwk].flatMap((owner) => JWK_PRIVATE_MEMBERS.flatMap((member) => ambientJsonSecrets('google.privateKey', owner, member))),
  ];
}

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const HTTP_EDGE_SPACE = /^[\t\n\r ]+|[\t\n\r ]+$/gu;

/**
 * Header pairs as `new Headers(sequence)` accepts them: every element a two-item array whose items convert to byte strings, a token
 * name, and a value without NUL, CR or LF once its edge whitespace is removed. One bad pair rejects the whole array, so nothing is sent.
 */
export function headerPairs(init: unknown): readonly (readonly unknown[])[] | undefined {
  if (!Array.isArray(init)) return undefined;
  for (const pair of init as unknown[]) {
    if (!Array.isArray(pair) || pair.length !== 2) return undefined;
    const [name, value] = (pair as unknown[]).map(jsString);
    if (name === undefined || value === undefined || !HTTP_TOKEN.test(name)) return undefined;
    const trimmed = value.replace(HTTP_EDGE_SPACE, '');
    if ([...value].some((unit) => unit.codePointAt(0)! > 0xff) || /[\r\n]/u.test(trimmed) || trimmed.includes('\0')) return undefined;
  }
  return init as unknown[][];
}

/**
 * `new Headers` appends a repeated name, compared case-insensitively, and the request carries the values, edge whitespace removed, joined
 * by ", " (`set-cookie` stays separate). Each repeated name's joined text, under the name as first written.
 */
export function joinedHeaders(entries: readonly (readonly [string, unknown])[]): Readonly<Record<string, string>> {
  const groups = new Map<string, { name: string; values: string[] }>();
  for (const [name, value] of entries) {
    const text = presentString(value);
    const lower = name.toLowerCase();
    if (text === undefined || lower === 'set-cookie') continue;
    const group = groups.get(lower) ?? { name, values: [] };
    group.values.push(text.replace(HTTP_EDGE_SPACE, ''));
    groups.set(lower, group);
  }
  return Object.fromEntries([...groups.values()].filter(({ values }) => values.length > 1).map(({ name, values }) => [name, values.join(', ')]));
}

/** `fromImpersonatedJSON`: a length of at most 256 (an array's element count), then a target principal in the converted URL. */
export function impersonationTarget(url: unknown): boolean {
  try {
    if (Number((url as { length?: unknown }).length) > 256) return false;
  } catch {
    return false;
  }
  const text = jsString(url);
  return text !== undefined && /(?<target>[^/]+):(generateAccessToken|generateIdToken)$/u.test(text);
}
