// ------------------------------------------------------------------------------------------------
//                environment.ts - The credential variables only OpenCode's bundled libraries read (item 6, D59) - Dependencies: boundedFile, credentialRoutes, json
// ------------------------------------------------------------------------------------------------

import { resolve } from 'node:path';

import { readOpenCodeFileBounded } from '../boundedFile.js';
import type { OpenCodeProcessContext } from '../configurationContext.js';
import { openCodeSliceSpelling } from '../credentialForms.js';
import { openCodeParsedUrl, openCodePercentSpelling, openCodeProxyJsonSpellings, openCodeProxyPassword, openCodeUrlQueryEntries } from '../credentialUrls.js';
import { OPENCODE_CREDENTIAL_SOURCES, OPENCODE_WEBSOCKET_PROXY_VARIABLES,
  type OpenCodeCredentialObservation, type OpenCodeWrittenCredential } from '../credentialSources.js';
import { openCodeJsonEntries, openCodeJsonParsed, openCodeJsonRecord, openCodeJsonSpellings, openCodeWithJsonSpellings } from './json.js';
import { openCodeProxyAuthorization } from './proxyAuthorization.js';
import { OPENCODE_AMBIENT_FILE_BYTES, type OpenCodeAmbientCredentials, type OpenCodeAmbientLaunch } from './types.js';

/**
 * The credential variables OpenCode's bundled libraries read that OpenCode itself neither documents nor lists in its
 * integration catalog, as the binary sweep classifies them (`tests/support/ambientSweep.json`): the AWS SDK's session
 * and container tokens, the Anthropic, OpenAI and Azure SDKs' own keys, the Claude agent SDK's (handed to the Claude
 * Code it runs), sigstore's CI tokens, and the gcloud proxy password the Claude agent SDK passes on.
 */
export const OPENCODE_LIBRARY_CREDENTIAL_VARIABLES: readonly string[] = OPENCODE_CREDENTIAL_SOURCES.libraryVariable.names;
/** The prefix a bundled library builds credential names from: the AWS SDK's bearer token per service (`AWS_BEARER_TOKEN_<SERVICE>`). */
export const OPENCODE_LIBRARY_CREDENTIAL_PREFIXES: readonly string[] = OPENCODE_CREDENTIAL_SOURCES.libraryVariable.prefixes;
/** The variables naming a file whose contents are a credential: an identity token, a session ingress token, an mTLS client key; host credentials, by their fields. */
export const OPENCODE_LIBRARY_CREDENTIAL_FILES: readonly string[] = OPENCODE_CREDENTIAL_SOURCES.libraryCredentialFile.names;
/**
 * The variables naming Claude Code's background handoff files, JSON the Claude Code the agent SDK runs reads: the auth
 * snapshot (`gatewayToken`, or `accessToken` and its scopes) and the socket tokens (`claimAuth`, `ptyAuth`, `rvAuth`).
 */
export const OPENCODE_LIBRARY_HANDOFF_FILES: readonly string[] = OPENCODE_CREDENTIAL_SOURCES.handoffToken.names;
const HANDOFF_FIELDS = Object.freeze(['gatewayToken', 'accessToken', 'claimAuth', 'ptyAuth', 'rvAuth']);
/** OpenTelemetry's header variables (`name=value`, comma-separated, percent-encoded), as its bundled exporter reads them. */
export const OPENCODE_LIBRARY_HEADER_VARIABLES: readonly string[] = OPENCODE_CREDENTIAL_SOURCES.otlpHeader.names;
/** The Claude agent SDK's headers for the Claude Code it runs, one `Name: value` a line. */
export const OPENCODE_LIBRARY_LINE_HEADER_VARIABLES: readonly string[] = OPENCODE_CREDENTIAL_SOURCES.anthropicHeader.names;
/** The proxy variables fetch, npm and the Claude agent SDK read: a URL whose userinfo can hold a password. */
const websocketProxyNames: ReadonlySet<string> = new Set(OPENCODE_WEBSOCKET_PROXY_VARIABLES);
export const OPENCODE_LIBRARY_PROXY_VARIABLES: readonly string[] = OPENCODE_CREDENTIAL_SOURCES.inheritedProxy.names
  .filter((name) => !websocketProxyNames.has(name));

type HeaderValue = Readonly<{ name: string; value: string; written: string; start: number }>;

/** OpenCode's explicit exporter reads the general variable as raw pairs. The bundled
 * exporter's parseKeyPairsIntoRecord reads each variable up to the first semicolon. */
function otlpHeaders(text: string, general: boolean): readonly HeaderValue[] {
  const raw = new Map<string, HeaderValue>();
  const decoded = new Map<string, HeaderValue>();
  for (const segment of text.matchAll(/[^,]+/gu)) {
    const pair = segment[0];
    const separator = pair.indexOf('=');
    const rawName = separator < 0 ? pair : pair.slice(0, separator);
    const rawValue = separator < 0 ? '' : pair.slice(separator + 1);
    const start = segment.index + separator + 1;
    if (general && rawName.trim() && rawName !== '__proto__') {
      raw.set(rawName, { name: rawName, value: rawValue, written: rawValue, start });
    }
    if (separator <= 0) continue;
    const property = pair.indexOf(';');
    if (property >= 0 && property < separator) continue;
    const name = rawName.trim();
    const value = property < 0 ? rawValue : pair.slice(separator + 1, property);
    const written = value.trim();
    if (!name || !written) continue;
    try {
      const key = decodeURIComponent(name);
      if (key !== '__proto__') {
        decoded.set(key, { name: key, value: decodeURIComponent(written), written, start: start + value.indexOf(written) });
      }
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      // A malformed pair is discarded by the exporter. The raw OpenCode pair still applies for the general variable.
    }
  }
  const parsed = [...decoded.values()];
  const parsedSpans = new Map(parsed.map((header) => [header.start, header.written]));
  // An identical input span is the percent spelling of the parsed value and uses its D56 range.
  return [...parsed, ...[...raw.values()].filter(({ start, written }) => written && parsedSpans.get(start) !== written)];
}

function lineHeaders(text: string): readonly HeaderValue[] {
  const headers = new Map<string, HeaderValue>();
  for (const segment of text.matchAll(/[^\n]+/gu)) {
    const separator = segment[0].indexOf(':');
    if (separator <= 0) continue;
    const name = segment[0].slice(0, separator).trim();
    const raw = segment[0].slice(separator + 1);
    const written = raw.trim();
    if (name && name !== '__proto__') {
      headers.set(name, { name, value: written, written, start: segment.index + separator + 1 + raw.indexOf(written) });
    }
  }
  return [...headers.values()].filter(({ written }) => written);
}

function headerEntries(env: Readonly<Record<string, string>>, json: readonly string[]): OpenCodeCredentialObservation[] {
  const names = [...OPENCODE_LIBRARY_HEADER_VARIABLES, ...OPENCODE_LIBRARY_LINE_HEADER_VARIABLES];
  const spellings = openCodeJsonSpellings(json, names.flatMap((name) => env[name] ?? []));
  const observe = (text: string, headers: readonly HeaderValue[], source: 'otlpHeader' | 'anthropicHeader') =>
    headers.map(({ name, value, written, start }): OpenCodeCredentialObservation => {
      const encoding = value === written ? undefined : openCodePercentSpelling(written, value);
      const forms = (spellings.get(text) ?? []).map((spelling): OpenCodeWrittenCredential<'json'> => {
        const outer = openCodeSliceSpelling(spelling, start, start + written.length);
        return { ...outer, encoding: 'json', offsets: encoding ? encoding.offsets.map((offset) => outer.offsets[offset]!) : outer.offsets };
      });
      const entry = { name, mode: 'entry' } as const;
      return source === 'otlpHeader'
        ? { source, value, entry, spellings: encoding ? [encoding, ...forms] : forms }
        : { source, value, entry, spellings: forms };
    });
  return [
    ...OPENCODE_LIBRARY_HEADER_VARIABLES.flatMap((name) => {
      const text = env[name] ?? '';
      return observe(text, otlpHeaders(text, name === 'OTEL_EXPORTER_OTLP_HEADERS'), 'otlpHeader');
    }),
    ...OPENCODE_LIBRARY_LINE_HEADER_VARIABLES.flatMap((name) => {
      const text = env[name] ?? '';
      return observe(text, lineHeaders(text), 'anthropicHeader');
    }),
  ];
}

/** Claude accepts an env record of strings, an integer pid, and numeric process/expiry timestamps. */
function hostCredentialEnvironment(text: string): Readonly<Record<string, string>> | undefined {
  const host = openCodeJsonRecord(openCodeJsonParsed(text));
  const env = openCodeJsonRecord(host?.env);
  if (!host || !env || !Number.isInteger(host.pid)) return undefined;
  const numeric = (value: unknown) => (typeof value === 'number' || typeof value === 'string') && Number.isFinite(Number(value));
  if (!numeric(host.procStart) || (host.expiresAt != null && (!numeric(host.expiresAt) || Number(host.expiresAt) < Date.now()))) return undefined;
  const entries = Object.entries(env);
  if (!entries.every((entry): entry is [string, string] => typeof entry[1] === 'string')) return undefined;
  return Object.fromEntries(entries);
}

/**
 * For a server the provider launched, or the environment Claude Code's settings give it, every credential it holds
 * for a bundled library alone, at the 8-character floor: each variable above and each built on its prefixes; the
 * contents of each file a variable names (against OpenCode's working directory), except Claude Code's host credentials
 * (`{ env, expiresAt, pid, procStart }`), whose bearer (`env[CLAUDE_CODE_HOST_AUTH_ENV_VAR || 'ANTHROPIC_AUTH_TOKEN']`,
 * as Claude Code picks it) is learned and whose `env` is read by the literal rule and, once, as this
 * environment is; each handoff file's tokens, and the ticket of OpenCode's PTY restart handoff (`OPENCODE_PTY_HANDOFF`),
 * also as each JSON text writes them; each header OpenTelemetry's and the
 * Claude agent SDK's header variables send whose name the header rule calls secret, decoded as the exporter decodes it,
 * with an authorization scheme's token; and a proxy URL's password.
 */
export async function openCodeEnvironmentCredentials(launch: OpenCodeAmbientLaunch, source: 'inherited' | 'service' | 'settings' | 'handoff' = 'inherited',
  written: readonly string[] = []): Promise<OpenCodeAmbientCredentials> {
  const { env } = launch;
  let unread = 0;
  const observations = headerEntries(env, written);
  const variables = Object.entries(env).flatMap(([name, value]) => value && (OPENCODE_LIBRARY_CREDENTIAL_VARIABLES.includes(name)
    || OPENCODE_LIBRARY_CREDENTIAL_PREFIXES.some((prefix) => name.startsWith(prefix))) ? [value] : []);
  const variableSource = source === 'settings' ? 'settingsVariable' : source === 'handoff' ? 'handoffVariable' : 'libraryVariable';
  for (const value of variables) observations.push({ source: variableSource, value });
  const read = async (name: string) => {
    if (!env[name]) return undefined;
    const found = await readOpenCodeFileBounded(resolve(launch.cwd, env[name]), OPENCODE_AMBIENT_FILE_BYTES, launch.signal);
    if (found.kind === 'unread') unread += 1;
    return found.kind === 'text' ? found.text : undefined;
  };
  /** The JSON files read, whose learned values are protected as each writes them too. */
  const json = [...written];
  for (const name of OPENCODE_LIBRARY_CREDENTIAL_FILES) {
    const text = await read(name);
    if (text === undefined) continue;
    if (name !== 'CLAUDE_CODE_HOST_CREDS_FILE') {
      observations.push({ source: 'libraryCredentialFile', value: text });
      continue;
    }
    const hostEnv = hostCredentialEnvironment(text);
    if (!hostEnv) continue;
    json.push(text);
    observations.push({ source: 'hostCredential', value: hostEnv[env.CLAUDE_CODE_HOST_AUTH_ENV_VAR || 'ANTHROPIC_AUTH_TOKEN'] },
      ...openCodeJsonEntries('hostEnvironment', hostEnv));
    if (source === 'handoff') continue;
    const nested = await openCodeEnvironmentCredentials({ ...launch, env: hostEnv }, 'handoff', [text]);
    observations.push(...nested.observations);
    unread += nested.unread;
  }
  for (const name of OPENCODE_LIBRARY_HANDOFF_FILES) {
    const text = await read(name);
    if (text !== undefined) json.push(text);
    const handoff = openCodeJsonRecord(openCodeJsonParsed(text));
    for (const field of HANDOFF_FIELDS) observations.push({ source: 'handoffToken', value: handoff?.[field] });
  }
  // OpenCode's PTY restart handoff, which a replacement server reads from its environment and removes (JSON: its ticket).
  if (env.OPENCODE_PTY_HANDOFF) {
    json.push(env.OPENCODE_PTY_HANDOFF);
    observations.push({ source: 'ptyHandoffEnvironment', value: openCodeJsonRecord(openCodeJsonParsed(env.OPENCODE_PTY_HANDOFF))?.ticket });
  }
  const processEnvironment = source === 'inherited' || source === 'service';
  const proxyNames = processEnvironment ? OPENCODE_CREDENTIAL_SOURCES.inheritedProxy.names : OPENCODE_LIBRARY_PROXY_VARIABLES;
  const proxySpellings = openCodeJsonSpellings(written, proxyNames.flatMap((name) => env[name] ?? []));
  if (processEnvironment) observations.push(...openCodeProxyAuthorization(env, source === 'service' ? proxySpellings : undefined));
  for (const name of proxyNames) {
    const url = env[name];
    if (!url) continue;
    const parsed = openCodeParsedUrl(url);
    if (!parsed) continue;
    const outer = proxySpellings.get(url) ?? [];
    if (!websocketProxyNames.has(name)) {
      observations.push(...openCodeUrlQueryEntries(source === 'settings' ? 'configuredUrlQuery' : 'rawUrlQuery', url, outer, parsed));
    }
    const password = openCodeProxyPassword(url, parsed);
    if (!password) continue;
    const { value, spellings, span, written: passwordSource } = password;
    if (source === 'inherited') {
      observations.push({ source: 'inheritedProxy', value, spellings });
      continue;
    }
    const forms = openCodeProxyJsonSpellings(outer, span, passwordSource);
    observations.push({ source: source === 'service' ? 'serviceProxy' : source === 'settings' ? 'settingsProxy' : 'handoffProxy',
      value, spellings: [...spellings, ...forms] });
  }
  return { observations: openCodeWithJsonSpellings(observations, json), untraced: 0, unread };
}

export function openCodeProcessEnvironmentCredentials(context: OpenCodeProcessContext) {
  return context.kind === 'service' ? openCodeEnvironmentCredentials(context.process, 'service', context.environmentText ? [context.environmentText] : [])
    : openCodeEnvironmentCredentials(context.process);
}
