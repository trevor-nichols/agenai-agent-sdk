// ------------------------------------------------------------------------------------------------
//                googleValues.ts - What each Google client route sends, as google-auth-library converts and encodes it (item 6) - Dependencies: credentialUrls, json
// ------------------------------------------------------------------------------------------------

import type { OpenCodeCredentialObservation } from '../credentialSources.js';
import { openCodeFormSpelling, openCodeUrlQueryEntries } from '../credentialUrls.js';
import { openCodeGoogleCachedSubject, openCodeGoogleOptionValue as optionValue, type OpenCodeGoogleRoute,
  type OpenCodeGoogleSubject } from './googleAccounts.js';
import { openCodeJsonParsed, openCodeJsonRecord as record, openCodeJsonSpellings, openCodeJsonWritten, openCodeWithJsonSpellings,
  type OpenCodeJson as Json } from './json.js';

export type OpenCodeGoogleRead = (path: string, encoding?: 'utf8' | 'latin1') => Promise<string | undefined>;

export type OpenCodeGoogleFound = {
  observations: OpenCodeCredentialObservation[];
  locations: unknown[];
  document: string;
};
type Found = OpenCodeGoogleFound;

/** The text a URLSearchParams body, a Headers object or a Basic pair's template literal sends for a JSON value the client accepted. */
function sentText(value: unknown): string | undefined {
  const text = typeof value === 'string' ? value
    : (typeof value === 'number' && value) || Array.isArray(value) ? optionValue(String, value) : undefined;
  return text || undefined;
}

/** STS and Google's OAuth token endpoints put the exact value in a URLSearchParams body. */
function formSpellings(value: string) {
  const spelling = openCodeFormSpelling(value);
  return spelling ? { spellings: [spelling] } : {};
}

/** The members of a JSON Web Key that hold its private key. */
const JWK_PRIVATE = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k'];

/**
 * What the bundled jwa signer hands `Sign.sign` for a service account's `private_key` (it accepts any object): a PEM
 * string, or a key object's `key` (a PEM, or a JWK's private members) and `passphrase`. A bare JWK, which only some
 * runtimes take, is read the same way.
 */
function signingKeys(key: unknown): unknown[] {
  if (typeof key === 'string') return [key];
  const object = record(key);
  if (!object) return [];
  const jwks = [record(object.key), object].filter((jwk): jwk is Json => jwk !== undefined);
  return [object.key, object.passphrase, ...jwks.flatMap((jwk) => JWK_PRIVATE.map((member) => jwk[member]))].map(sentText);
}

/**
 * A `form` value goes in a URLSearchParams body and a `basic` one into a Basic pair, each converted to a string and
 * learned with what the document writes for it; a `key` is signed with.
 */
function addFields(found: Found, use: 'form' | 'basic' | 'key', ...values: readonly unknown[]): void {
  for (const value of values) {
    const sent = use === 'key' ? undefined : sentText(value);
    const texts = use === 'key' ? signingKeys(value) : sent === undefined ? [] : [sent, ...openCodeJsonWritten(value, [found.document])];
    found.observations.push(...texts.flatMap((text, index): OpenCodeCredentialObservation[] => typeof text !== 'string' ? []
      : [{ source: 'googleField', value: text, ...use === 'form' && index === 0 ? formSpellings(text) : {} }]));
  }
}

/** HTTP whitespace `Headers` strips from either end of a value. */
const HTTP_WHITESPACE = /^[\t\n\r ]+|[\t\n\r ]+$/gu;

/**
 * The URL supplier's headers as gaxios's `new Headers` takes them: a record, or a list of `[name, value]` pairs (any
 * other entry throws and nothing is sent). Each value is sent as its string, and values whose names match in any case
 * go out joined with `, `.
 */
function urlHeaders(headers: unknown, document: string): OpenCodeCredentialObservation[] {
  const pairs = Array.isArray(headers) ? headers.every((pair) => Array.isArray(pair) && pair.length === 2)
    ? headers.map(([name, value]: readonly unknown[]) => [optionValue(String, name), value] as const) : []
    : Object.entries(record(headers) ?? {});
  const sent = pairs.flatMap(([name, value]) => {
    const text = sentText(value);
    return name === undefined || text === undefined ? [] : [[name, text, openCodeJsonWritten(value, [document])] as const];
  });
  const joined = new Map<string, { name: string; values: string[] }>();
  for (const [name, text] of sent) {
    const group = joined.get(name.toLowerCase()) ?? { name, values: [] };
    group.values.push(text.replace(HTTP_WHITESPACE, ''));
    joined.set(name.toLowerCase(), group);
  }
  const values = [...sent.flatMap(([name, text, written]) => [text, ...written].map((value) => [name, value] as const)),
    ...[...joined.values()].filter((group) => group.values.length > 1).map(({ name, values }) => [name, values.join(', ')] as const)];
  return values.map(([name, value]): OpenCodeCredentialObservation => ({ source: 'googleHeader', value, entry: { name, mode: 'entry' } }));
}

/** OAuthClientAuthHandler encodes `${clientId}:${clientSecret || ''}`, so a missing client ID is sent as `undefined`. */
function addBasic(found: Found, id: unknown, secret: unknown): void {
  const password = sentText(secret);
  const user = password === undefined ? undefined : optionValue(String, id);
  if (user !== undefined) found.observations.push({ source: 'googleBasic', value: Buffer.from(`${user}:${password}`, 'utf8').toString('base64') });
}

/** Gaxios and the clients build each URL with `new URL`, which converts an array to its string. */
function addUrls(found: Found, ...values: readonly unknown[]): void {
  const urls = values.flatMap((url) => {
    const text = typeof url === 'string' ? url : Array.isArray(url) ? sentText(url) : undefined;
    return text === undefined ? [] : [text];
  });
  const written = openCodeJsonSpellings([found.document], urls);
  for (const url of urls) found.observations.push(...openCodeUrlQueryEntries('configuredUrlQuery', url, written.get(url)));
}

/** A subject token STS sends, with its form spelling, and what the file writes for a converted one. */
function subjectTokens(token: unknown, text: string): OpenCodeCredentialObservation[] {
  const value = sentText(token);
  if (value === undefined) return [];
  return openCodeWithJsonSpellings([{ source: 'googleJsonToken', value, ...formSpellings(value) },
    ...openCodeJsonWritten(token, [text]).map((written): OpenCodeCredentialObservation => ({ source: 'googleJsonToken', value: written }))], [text]);
}

async function readSubject(subject: OpenCodeGoogleSubject, read: OpenCodeGoogleRead, executableAllowed: boolean, found: Found): Promise<void> {
  switch (subject.kind) {
    case 'programmatic':
      return;
    case 'file': {
      if (typeof subject.path !== 'string') return;
      const text = await read(subject.path);
      if (subject.field === undefined) {
        if (text) found.observations.push({ source: 'googleTokenFile', value: text, ...formSpellings(text) });
      } else if (text !== undefined) {
        const json = openCodeJsonParsed(text);
        const field = optionValue(String, subject.field);
        found.observations.push(...subjectTokens(field !== undefined && typeof json === 'object' && json !== null ? Reflect.get(json, field) : undefined, text));
      }
      return;
    }
    case 'url':
      found.observations.push(...urlHeaders(subject.headers, found.document));
      addUrls(found, subject.url);
      return;
    case 'aws':
      addUrls(found, ...subject.urls);
      return;
    case 'executable':
      if (executableAllowed && typeof subject.output === 'string' && subject.output) {
        const text = await read(subject.output);
        if (text !== undefined) found.observations.push(...subjectTokens(openCodeGoogleCachedSubject(record(openCodeJsonParsed(text))), text));
      }
      return;
    case 'certificate':
      found.locations.push(subject.location);
      return;
  }
}

/** Every value a validated client route sends, from its own fields and its subject source. */
export async function openCodeGoogleRouteValues(route: OpenCodeGoogleRoute, read: OpenCodeGoogleRead,
  executableAllowed: boolean, found: Found): Promise<void> {
  switch (route.kind) {
    case 'user':
      addFields(found, 'form', route.secret, route.refresh);
      break;
    case 'externalUser':
      addFields(found, 'basic', route.secret);
      addFields(found, 'form', route.refresh);
      addBasic(found, route.id, route.secret);
      addUrls(found, route.url);
      break;
    case 'external':
      if (route.id) {
        addFields(found, 'basic', route.secret);
        addBasic(found, route.id, route.secret);
      }
      addUrls(found, ...route.urls);
      await readSubject(route.subject, read, executableAllowed, found);
      break;
    case 'jwt':
      addFields(found, 'key', route.key);
      break;
  }
}
