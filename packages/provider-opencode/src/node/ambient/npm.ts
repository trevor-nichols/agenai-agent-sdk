// ------------------------------------------------------------------------------------------------
//                npm.ts - Every credential OpenCode's npm configuration holds, for its bundled npm-registry-fetch (item 6) - Dependencies: boundedFile, npmChain
// ------------------------------------------------------------------------------------------------

import { join, resolve } from 'node:path';

import { readOpenCodeFileBounded } from '../boundedFile.js';
import { openCodeSliceSpelling } from '../credentialForms.js';
import type { OpenCodeCredentialObservation, OpenCodeWrittenCredential } from '../credentialSources.js';
import { openCodeParsedUrl, openCodeProxyPassword, openCodeUrlQueryEntries, openCodeUrlQueryOuter } from '../credentialUrls.js';
import { openCodeNpmConfiguration, openCodeNpmConfiguredSpan, openCodeNpmOrigin, openCodeNpmPackageFolders, openCodeNpmSyntax,
  type OpenCodeNpmField, type OpenCodeNpmGaps } from './npmChain.js';
import type { OpenCodeAmbientCredentials, OpenCodeAmbientLaunch } from './types.js';

export { openCodeNpmExpanded } from './npmChain.js';

/**
 * A registry entry's settings (`//host/path/:<field>`), npm's own list of them (`nerfDarts` in its bundled config
 * definitions, `tests/support/ambientCredentials.json`), and what each holds as `npm-registry-fetch` reads it: a
 * credential it sends, a file whose contents are one (`keyfile`, the TLS client key), or what is none.
 */
export const OPENCODE_NPM_ENTRY_FIELDS = Object.freeze({
  _auth: 'credential', _authToken: 'credential', _password: 'credential', certfile: 'path', email: 'ordinary', keyfile: 'credential file',
  username: 'ordinary',
} as const);
/** An entry's fields by their lowercased name, as npm's environment layer lowercases an unscoped key (`npm_config__authToken`). */
const FIELDS = new Map(Object.keys(OPENCODE_NPM_ENTRY_FIELDS).map((field) => [field.toLowerCase(), field]));
/** npm's top-level credential settings beside an entry's own fields: the TLS client key and a one-time password. */
const TOP_LEVEL = ['key', 'otp'];
/** npm's proxy settings: a URL whose userinfo can hold a password. */
const PROXIES = ['proxy', 'https-proxy', 'http-proxy'];
const KEY_FILE_MAX_BYTES = 1_048_576;

type NpmText = OpenCodeNpmField & Readonly<{ value: string }>;
type NpmLayer = Readonly<Record<string, OpenCodeNpmField>>;

const fieldText = (field: OpenCodeNpmField | undefined): NpmText | undefined =>
  typeof field?.value === 'string' && field.value !== '' ? { ...field, value: field.value } : undefined;

/**
 * `ini` JSON-parses a quoted value and `@npmcli/config` keeps a non-string, so `npm-registry-fetch` sends a truthy
 * number or array token, `_auth` or `otp` through `` `Bearer ${token}` ``, `` `Basic ${auth}` `` or a header: its
 * JavaScript string. An object would send only `[object Object]`.
 */
function sentText(field: OpenCodeNpmField | undefined): readonly NpmText[] {
  if (typeof field?.value === 'string') return [fieldText(field) ?? []].flat();
  const text = field && ((typeof field.value === 'number' && field.value) || Array.isArray(field.value)) ? String(field.value) : '';
  if (!field || !text) return [];
  // Printing the file shows the JSON the quotes held, a literal past 2^53 or the list itself.
  return [{ source: field.source, value: text }, ...field.literal && field.literal !== text ? [{ source: field.source, value: field.literal }] : []];
}

/** `npm-registry-fetch`'s Basic pair of a truthy `username` and `_password`, by its own expressions on the parsed values. */
function basicPair(username: unknown, password: unknown): string | undefined {
  if (!username || !password) return undefined;
  try {
    // Buffer.from takes the parsed value as npm passes it: a number throws, an array is read as bytes.
    return Buffer.from(`${username}:${Buffer.from(password as string, 'base64').toString('utf8')}`, 'utf8').toString('base64');
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return undefined;
  }
}

/** Each registry entry's settings from every layer, with the origin of each value. */
function entriesOf(layers: readonly NpmLayer[]): ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, OpenCodeNpmField>>> {
  const entries = new Map<string, Map<string, Map<string, OpenCodeNpmField>>>();
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer)) {
      const at = key.lastIndexOf(':');
      const scoped = key.startsWith('//') && at >= 2;
      const [entry, name] = scoped ? [key.slice(0, at), key.slice(at + 1)] : ['', key];
      const field = value.source === 'environment' && !scoped ? FIELDS.get(name)
        : Object.hasOwn(OPENCODE_NPM_ENTRY_FIELDS, name) ? name : undefined;
      if (!field || value.value === undefined || value.value === null || value.value === '') continue;
      const fields = entries.get(entry) ?? new Map<string, Map<string, OpenCodeNpmField>>();
      const settings = fields.get(field) ?? new Map<string, OpenCodeNpmField>();
      settings.set(JSON.stringify([value.source, value.value, value.changes, value.spellings]), value);
      fields.set(field, settings);
      entries.set(entry, fields);
    }
  }
  return entries;
}

/**
 * Every credential the layers of npm's configuration hold, whichever registry and host a request would select (D59),
 * paired as npm's merged view pairs them, so a field in one layer meets its partner in another: each registry entry's
 * (`//host/path/:<field>`) and the unscoped settings' `_authToken`, `_auth` and `_password`; the `Basic` token of each
 * of an entry's `username`s with each of its `_password`s decoded; and, for each `certfile` with each `keyfile`, the TLS
 * client key in the file `keyfile` names, read as utf8 as `npm-registry-fetch` reads it (a file not read in time is
 * untraced); the top-level `key` and `otp`; and the password in a proxy setting's URL.
 */
async function learned(layers: readonly NpmLayer[], launch: OpenCodeAmbientLaunch, gaps: OpenCodeNpmGaps): Promise<OpenCodeCredentialObservation[]> {
  const observations: OpenCodeCredentialObservation[] = [];
  const substitutions = (field: NpmText, start: number, end: number, learn: (from: number, to: number) => void) => {
    let includesRaw = false;
    for (const change of field.changes ?? []) {
      if (change.start >= end) break;
      if (change.end <= start || change.kind === 'empty') continue;
      includesRaw = true;
      if (change.kind !== 'substitution') continue;
      const from = Math.max(start, change.valueStart);
      const to = Math.min(end, change.end);
      if (from < to) learn(from, to);
    }
    return includesRaw;
  };
  const credentials = (field: NpmText) => {
    const { value, spellings } = field;
    const span = [0, value.length] as const;
    const referenceText = openCodeNpmSyntax(value, openCodeNpmOrigin(field), span);
    if (substitutions(field, 0, value.length, (from, to) => {
      observations.push({ source: 'npmSubstitution', value: value.slice(from, to) });
    })) observations.push({ source: 'npmExpandedField', value, referenceText });
    else if (field.source === 'environment') observations.push({ source: 'npmEnvironment', value, referenceText });
    else observations.push({ source: 'npmConfiguration', value, referenceText, spellings });
  };
  for (const layer of layers) {
    for (const name of TOP_LEVEL) {
      const fields = name === 'otp' ? sentText(layer[name]) : [fieldText(layer[name]) ?? []].flat();
      for (const field of fields) credentials(field);
    }
    for (const name of PROXIES) {
      const proxy = fieldText(layer[name]);
      if (!proxy) continue;
      const parsed = openCodeParsedUrl(proxy.value);
      if (!parsed) continue;
      const origin = openCodeNpmOrigin(proxy);
      observations.push(...openCodeUrlQueryEntries('configuredUrlQuery', proxy.value, undefined, parsed, (value, [start, end], written) => {
        const referenceText = openCodeNpmSyntax(value, origin, [start, end], written);
        const configured = openCodeNpmConfiguredSpan(proxy, start, end);
        const source = proxy.written;
        const spelling = configured && written && source
          ? { ...openCodeUrlQueryOuter(written, configured[0], source), encoding: source.encoding } : undefined;
        return { referenceText, spelling };
      }));
      const password = openCodeProxyPassword(proxy.value, parsed);
      if (!password) continue;
      const { value, span, spellings, written: passwordSource } = password;
      const expanded = substitutions(proxy, ...span, (from, to) => {
        if (from === span[0] && to === span[1]) return;
        // Widen a substitution to the decoded units it supplies. Every spelling inherits their classification.
        const offsets = passwordSource.offsets;
        const start = offsets.findIndex((offset) => offset > from - span[0]) - 1;
        const after = offsets.find((offset) => offset >= to - span[0]);
        const end = offsets.lastIndexOf(after!);
        const forms = spellings.map((spelling) => ({ ...openCodeSliceSpelling(spelling, start, end), encoding: spelling.encoding }));
        observations.push({ source: 'npmRawProxy', value: value.slice(start, end), referenceText: undefined, spellings: forms });
      });
      const referenceText = openCodeNpmSyntax(value, origin, span, passwordSource);
      if (proxy.source === 'environment' || expanded) {
        observations.push({ source: 'npmRawProxy', value, referenceText, spellings });
        continue;
      }
      const configured = openCodeNpmConfiguredSpan(proxy, ...span);
      const written = proxy.written;
      const forms: OpenCodeWrittenCredential<'json' | 'ini'>[] = [];
      if (written && configured) {
        const outer = openCodeSliceSpelling(written, ...configured);
        forms.push({ text: outer.text, encoding: written.encoding, offsets: passwordSource.offsets.map((offset) => outer.offsets[offset]!) });
      }
      observations.push({ source: 'npmConfiguredProxy', value, referenceText, spellings: [...spellings, ...forms] });
    }
  }
  const read = (path: string) => readOpenCodeFileBounded(resolve(launch.cwd, path), KEY_FILE_MAX_BYTES, launch.signal);
  for (const fields of entriesOf(layers).values()) {
    const all = (field: string) => [...fields.get(field)?.values() ?? []];
    const texts = (field: string) => new Set(all(field).flatMap((setting) => fieldText(setting)?.value ?? []));
    for (const field of [...all('_authToken').flatMap(sentText), ...all('_auth').flatMap(sentText),
      ...all('_password').flatMap((setting) => fieldText(setting) ?? [])]) credentials(field);
    for (const username of new Set(all('username').map(({ value }) => value))) {
      for (const password of new Set(all('_password').map(({ value }) => value))) {
        const value = basicPair(username, password);
        if (value) observations.push({ value, source: 'npmBasic' });
      }
    }
    for (const certfile of texts('certfile')) {
      for (const keyfile of texts('keyfile')) {
        const [cert, key] = await Promise.all([read(certfile), read(keyfile)]);
        if (cert.kind === 'unread' || key.kind === 'unread') gaps.unread += 1;
        else if (cert.kind === 'text' && key.kind === 'text') observations.push({ value: key.text, source: 'npmKeyFile' });
      }
    }
  }
  return observations;
}

/**
 * For a server the provider launched, every credential OpenCode 2.2.5's npm configuration holds, loaded as its bundled
 * `@npmcli/config` loads it (`npmChain.ts`) once per package folder under its cache (`$XDG_CACHE_HOME`, else
 * `$HOME/.cache`, then `opencode/npm`) and once for a folder not made yet, from every layer the loads read, paired across
 * them. A home npm needs but the environment lacks, and package folders past the bound, are untraced.
 */
export async function openCodeNpmCredentials(launch: OpenCodeAmbientLaunch): Promise<OpenCodeAmbientCredentials> {
  const { env } = launch;
  const gaps: OpenCodeNpmGaps = { untraced: 0, unread: 0 };
  const cache = env.XDG_CACHE_HOME || (env.HOME ? join(env.HOME, '.cache') : undefined);
  if (!cache) gaps.untraced += 1;
  const folders = cache ? await openCodeNpmPackageFolders(join(cache, 'opencode'), launch, gaps) : [];
  const layers = (await Promise.all([undefined, ...folders].map((folder) => openCodeNpmConfiguration(launch, folder, gaps)))).flat();
  const observations = await learned(layers, launch, gaps);
  return { observations, ...gaps };
}
