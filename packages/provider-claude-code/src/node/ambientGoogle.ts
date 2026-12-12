// ------------------------------------------------------------------------------------------------
//                ambientGoogle.ts - Google's application default credentials, every source, read as Claude Code's google-auth-library reads them
// ------------------------------------------------------------------------------------------------
// On a Google Cloud route Claude Code authenticates with `new GoogleAuth({ scopes, projectId })`, which
// finds its credentials (tests/support/releases/2.1.328/ambient-stores.json pins it) in the file
// `GOOGLE_APPLICATION_CREDENTIALS` names, relative to Claude's working directory, else in gcloud's
// well-known file under `$HOME/.config/gcloud` (`%APPDATA%\gcloud` on Windows), else from the metadata
// server. Both files are read on every route, never only the one the library would select (D59), each
// parsed whole as JSON, and the client's validated source learned, nested impersonations included: an authorized user's
// client secret and refresh token, a service account's private key, an impersonation's source
// credentials, an external account's client secret (and the `Basic` credential the library builds from
// it and the client id) and its credential source (a subject token file, the private key file a
// certificate config names, an executable's cached response, a URL source's URL and headers). A PEM value
// yields its private key blocks only (ambientReader.ts), never a certificate beside one. The bearer Claude
// sends is never in a file: the library mints it (Google's token endpoint, IAM credentials for an
// impersonation, Google's STS from a subject token a program, a URL or AWS metadata may supply), so on a
// Google route every file is untraced besides, and without a file the metadata server is.

import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';

import {
  ambientHome, ambientJson, ambientJsonSecrets, ambientKeyFile, ambientPath, ambientRecord, ambientSecrets, jsString, type AmbientJson, type ClaudeCodeAmbientReader,
} from './ambientReader.js';
import { headerPairs, impersonationTarget, joinedHeaders, presentString, serviceAccountKeyInput, truthyString } from './ambientGoogleShapes.js';
import { claudeCodeIsRegularFile, claudeCodeReadBytes } from './configurationReads.js';
import { credentialFieldSpelling, parseCredentialJson } from './credentialSpellings.js';
import { claudeCodeUrlSecrets } from './credentialUrls.js';
import { claudeCodeCredentialEntry, claudeCodeFormCredentialForms, claudeCodeJsonCredentialForms, claudeCodeLearnedForms, type ClaudeCodeLearnedValue, type CredentialOpaqueSource } from './credentialVariables.js';

/** As Claude's output may show it: the parsed string, and its JSON escape (a private key's line breaks) where that differs. */
const shown = (source: CredentialOpaqueSource, ...values: readonly unknown[]) => claudeCodeJsonCredentialForms(ambientSecrets(source, ...values));

/** An option as the library's `originalOrCamelOptions` reads it: its snake_case key, else the camelCase form. */
const optionKey = (json: AmbientJson | undefined, key: string): string =>
  json?.[key] != null ? key : key.replace(/_[^_]/gu, (part) => part.slice(1).toUpperCase());
const option = (json: AmbientJson | undefined, key: string): unknown => json?.[optionKey(json, key)];

/** gcloud's configuration directory, as the library finds it for its well-known files. */
const gcloudDirectory = (env: ClaudeCodeAmbientReader['env'], accountHome?: string) => env.CLOUDSDK_CONFIG
  || (process.platform === 'win32' ? join(env.APPDATA ?? '', 'gcloud') : join(ambientHome(env, accountHome) ?? '', '.config', 'gcloud'));

/**
 * A subject token file, as `FileSubjectTokenSupplier` reads it: the whole text for the `text` format, the field a `json` format names
 * (the rest of that document is no credential), with the form spelling the STS exchange's `URLSearchParams` body sends. A malformed
 * JSON file, an unsupported format, or a field name whose conversion throws (`null`) supplies no token.
 */
async function subjectToken(reader: ClaudeCodeAmbientReader, file: string, field?: string | null): Promise<ClaudeCodeLearnedValue[]> {
  const text = await reader.read(ambientPath(reader, file));
  if (field === undefined) return [...claudeCodeFormCredentialForms(shown('google.subjectToken.text', text))];
  if (text === undefined || field === null) return [];
  try {
    const parsed = parseCredentialJson(text);
    return parsed && typeof parsed === 'object' ? [...claudeCodeFormCredentialForms(ambientJsonSecrets('google.subjectToken.json', parsed, field, truthyString))] : [];
  } catch {
    return [];
  }
}

/** The certificate config selected by the supplier's override and default rules. */
async function certificateKeys(reader: ClaudeCodeAmbientReader, location: string | undefined): Promise<ClaudeCodeLearnedValue[]> {
  const config = location || reader.env.GOOGLE_API_CERTIFICATE_CONFIG
    || join(gcloudDirectory(reader.env, reader.accountHome), 'certificate_config.json');
  const configPath = ambientPath(reader, config);
  if (!await claudeCodeIsRegularFile(configPath)) return [];
  const document = await ambientJson(reader, configPath);
  const workload = ambientRecord(ambientRecord(document?.cert_configs)?.workload);
  const certPath = workload?.cert_path;
  const keyPath = workload?.key_path;
  if (typeof certPath !== 'string' || !certPath || !keyPath) return [];
  const certificate = await claudeCodeReadBytes(ambientPath(reader, certPath), {
    onUnreadable: () => reader.onUntraced('ambient:unreadable'),
  });
  if (certificate === undefined) return [];
  try {
    new X509Certificate(certificate);
  } catch {
    return [];
  }
  return typeof keyPath === 'string' ? ambientKeyFile('google.certificateKey', await reader.read(ambientPath(reader, keyPath))) : [];
}

const EXECUTABLE_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:';
const EXECUTABLE_MAX_VERSION = 1;

/** Match the native numeric comparisons without letting one malformed ADC abort the other store's read. */
function executableNumber(value: unknown): number | undefined {
  try {
    return Number(value);
  } catch {
    return undefined;
  }
}

/** The handler selects a successful, current response before the client uses its subject token. */
async function cachedResponse(reader: ClaudeCodeAmbientReader, file: string): Promise<ClaudeCodeLearnedValue[]> {
  const text = await reader.read(ambientPath(reader, file));
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = parseCredentialJson(text);
  } catch {
    return ambientSecrets('google.cachedResponse.text', text);
  }
  // The native response constructor throws before its typed validation errors for JSON null.
  if (parsed === null) return ambientSecrets('google.cachedResponse.text', text);
  const response = ambientRecord(parsed);
  if (!response?.version || !response.success) return [];
  const { expiration_time: expiry, token_type: type } = response;
  const selected = type === EXECUTABLE_TOKEN_TYPE + 'saml2' ? 'saml_response'
    : type === EXECUTABLE_TOKEN_TYPE + 'id_token' || type === EXECUTABLE_TOKEN_TYPE + 'jwt' ? 'id_token' : undefined;
  if (!selected || !response[selected]) return [];
  const expires = executableNumber(expiry);
  // A noncoercible expiry throws inside retrieveCachedResponse, where the native handler quotes the file.
  if (expires === undefined) return ambientSecrets('google.cachedResponse.text', text);
  if (expires < Math.round(Date.now() / 1_000)) return [];
  const version = executableNumber(response.version);
  if (version === undefined || version > EXECUTABLE_MAX_VERSION || !expiry) return [];
  return selected === 'saml_response' ? [...claudeCodeFormCredentialForms(ambientJsonSecrets('google.cachedResponse.saml_response', response, 'saml_response', truthyString))]
    : [...claudeCodeFormCredentialForms(ambientJsonSecrets('google.cachedResponse.id_token', response, 'id_token', truthyString))];
}

/** Basic authentication encodes the interpolated ID beside the secret, which the handler sends only when it is truthy. */
const clientBasic = (id: unknown, secret: unknown) => {
  const user = jsString(id);
  return user === undefined ? []
    : claudeCodeLearnedForms(ambientSecrets('google.clientSecret', truthyString(secret)), (value) => [Buffer.from(`${user}:${value}`, 'utf8').toString('base64')]);
};

/** Not URL.canParse: once Node 22 optimizes it, it rejects a flat one-byte string with a non-ASCII character, which the parser accepts. */
function parsesAsUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

type ExternalSource =
  | { kind: 'aws'; settings: AmbientJson }
  | { kind: 'executable'; outputFile: unknown }
  | { kind: 'file'; path: string; field?: string | null }
  | { kind: 'url'; settings: AmbientJson }
  | { kind: 'certificate'; location?: string };

/** Match the native external-account constructor and validate its source before following any location. */
function externalSource(json: AmbientJson): ExternalSource | undefined {
  const audience = option(json, 'audience');
  const project = option(json, 'workforce_pool_user_project');
  const resourceManager = option(json, 'cloud_resource_manager_url');
  // `getProjectNumber` calls `audience.match`, so the audience is a string; `new URL` converts the resource manager's value.
  const managerUrl = jsString(resourceManager);
  if (typeof audience !== 'string' || (project && !/\/\/iam\.googleapis\.com\/locations\/[^/]+\/workforcePools\/[^/]+\/providers\/.+/u.test(audience))
    || (resourceManager && (managerUrl === undefined || !parsesAsUrl(managerUrl)))) return undefined;
  const original = ambientRecord(json.credential_source);
  const settings = ambientRecord(option(json, 'credential_source'));
  if (!settings) return undefined;
  // The external-account factory dispatches on these two snake_case fields before it constructs an identity-pool client.
  if (original?.environment_id) {
    if (option(json, 'aws_security_credentials_supplier')) return undefined;
    return typeof original.environment_id === 'string' && /^aws0*1$/u.test(original.environment_id) && option(settings, 'regional_cred_verification_url')
      ? { kind: 'aws', settings } : undefined;
  }
  if (original?.executable) {
    const executable = ambientRecord(original.executable);
    const command = executable?.command;
    if (typeof command !== 'string' || !command) return undefined;
    const timeout = executable?.timeout_millis === undefined ? 30_000 : executable.timeout_millis;
    const milliseconds = executableNumber(timeout);
    if (milliseconds === undefined || milliseconds < 5_000 || milliseconds > 120_000) return undefined;
    if (!/(?:[^\s"]+|"[^"]*")+/u.test(command) || !timeout) return undefined;
    return { kind: 'executable', outputFile: executable?.output_file };
  }
  if (option(json, 'subject_token_supplier')) return undefined;
  const format = ambientRecord(option(settings, 'format'));
  const type = option(format, 'type') || 'text';
  if (type !== 'text' && type !== 'json') return undefined;
  // The library requires only a truthy field name and indexes the parsed file with it, converting it as a property key.
  const field = type === 'json' ? option(format, 'subject_token_field_name') : undefined;
  if (type === 'json' && !field) return undefined;
  const file = option(settings, 'file');
  const url = option(settings, 'url');
  const certificate = option(settings, 'certificate');
  if ([file, url, certificate].filter(Boolean).length !== 1) return undefined;
  if (typeof file === 'string' && file) return { kind: 'file', path: file, ...(type === 'json' ? { field: jsString(field) ?? null } : {}) };
  if (url) return { kind: 'url', settings };
  const cert = ambientRecord(certificate);
  const location = cert?.certificate_config_location;
  if (location) return typeof location === 'string' && !cert?.use_default_certificate_config ? { kind: 'certificate', location } : undefined;
  return cert?.use_default_certificate_config ? { kind: 'certificate' } : undefined;
}

async function externalSourceSecrets(reader: ClaudeCodeAmbientReader, source: ExternalSource): Promise<ClaudeCodeLearnedValue[]> {
  switch (source.kind) {
    case 'file': return subjectToken(reader, source.path, source.field);
    case 'certificate': return certificateKeys(reader, source.location);
    case 'executable': return reader.env.GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES === '1' && typeof source.outputFile === 'string' && source.outputFile
      ? cachedResponse(reader, source.outputFile) : [];
    case 'aws':
      // The verification URL's `replace` runs before the supplier fetches credentials, so only a string one gets that far.
      if ((!reader.env.AWS_REGION && !reader.env.AWS_DEFAULT_REGION && !option(source.settings, 'region_url'))
        || (reader.env.AWS_ACCESS_KEY_ID && reader.env.AWS_SECRET_ACCESS_KEY)
        || typeof option(source.settings, 'regional_cred_verification_url') !== 'string') return [];
      // With a region and no environment credentials the supplier can use the metadata URL.
      return urlSourceSecrets(source.settings);
    case 'url': {
      const headers = option(source.settings, 'headers');
      const pairs = headerPairs(headers);
      // `new Headers` rejects the whole array for one bad pair, so the request is never sent.
      return Array.isArray(headers) && !pairs ? [] : urlSourceSecrets(source.settings, ambientRecord(headers), pairs);
    }
  }
}

function urlSourceSecrets(settings: AmbientJson, headerFields?: AmbientJson, pairs: readonly (readonly unknown[])[] = []): ClaudeCodeLearnedValue[] {
  const url = truthyString(settings.url);
  // A repeated name's joined text has no spelling of its own in the file; its parts keep theirs.
  const joined = joinedHeaders([...Object.entries(headerFields ?? {}), ...pairs.map((pair) => [String(pair[0]), pair[1]] as const)]);
  return [
    ...url === undefined ? [] : claudeCodeUrlSecrets(url, [], undefined, 'google.source.url', { written: credentialFieldSpelling(settings, 'url') }),
    ...Object.entries(headerFields ?? {}).flatMap(([name, value]) => claudeCodeCredentialEntry('google.source.headers', name, presentString(value), { written: credentialFieldSpelling(headerFields, name) })),
    ...pairs.flatMap((pair) => claudeCodeCredentialEntry('google.source.headers', String(pair[0]), presentString(pair[1]), { written: credentialFieldSpelling(pair, 1) })),
    ...Object.entries(joined).flatMap(([name, value]) => claudeCodeCredentialEntry('google.source.headers', name, value, { written: credentialFieldSpelling(joined, name) })),
  ];
}

/** Only the selected GoogleAuth client reads fields from an application-default credentials document. */
async function fileSecrets(reader: ClaudeCodeAmbientReader, json: AmbientJson | undefined, sites: Set<string>): Promise<ClaudeCodeLearnedValue[]> {
  if (!json) return [];
  switch (json.type) {
    case 'impersonated_service_account': {
      sites.add('google:impersonation');
      const url = json.service_account_impersonation_url;
      return url && impersonationTarget(url) ? fileSecrets(reader, ambientRecord(json.source_credentials), sites) : [];
    }
    case 'external_account': {
      sites.add('google:external_account');
      const source = externalSource(json);
      if (!source) return [];
      const id = option(json, 'client_id');
      return [
        ...(id ? [
          ...ambientJsonSecrets('google.clientSecret', json, optionKey(json, 'client_secret'), truthyString),
          ...clientBasic(id, option(json, 'client_secret')),
        ] : []),
        ...await externalSourceSecrets(reader, source),
      ];
    }
    case 'authorized_user':
    case 'external_account_authorized_user': {
      sites.add('google:access_token');
      if (json.type === 'authorized_user' && (!json.client_id || !json.client_secret || !json.refresh_token)) return [];
      const clientSecret = ambientJsonSecrets('google.clientSecret', json, 'client_secret', truthyString);
      // The external-account refresh handler sends any present token; the classic client reaches here only with a truthy one.
      const refreshToken = ambientJsonSecrets('google.refreshToken', json, 'refresh_token', presentString);
      return [
        ...claudeCodeFormCredentialForms(refreshToken),
        ...(json.type === 'authorized_user' ? claudeCodeFormCredentialForms(clientSecret)
          : [...clientSecret, ...clientBasic(json.client_id, json.client_secret)]),
      ];
    }
    default:
      sites.add('google:access_token');
      if (!json.client_email) return [];
      return typeof json.private_key === 'string'
        ? ambientKeyFile('google.privateKey', json.private_key, undefined, undefined, credentialFieldSpelling(json, 'private_key'))
        : serviceAccountKeyInput(ambientRecord(json.private_key), reader.locked);
  }
}

/** Every application default credential both files hold, on any route; `uses` (a Google route) reports where the bearer is minted. */
export async function claudeCodeGoogleCredentials(reader: ClaudeCodeAmbientReader, uses: boolean): Promise<readonly ClaudeCodeLearnedValue[]> {
  const { env } = reader;
  const named = env.GOOGLE_APPLICATION_CREDENTIALS || env.google_application_credentials;
  const base = process.platform === 'win32' ? env.APPDATA : (home => home && join(home, '.config'))(ambientHome(env, reader.accountHome));
  const paths = [named && ambientPath(reader, named), base && join(base, 'gcloud', 'application_default_credentials.json')].filter((path): path is string => !!path);
  const sites = new Set<string>();
  const files = await Promise.all([...new Set(paths)].map((path) => ambientJson(reader, path)));
  const learned = (await Promise.all(files.map((file) => fileSecrets(reader, file, sites)))).flat();
  if (files.every((file) => file === undefined)) sites.add('google:metadata');
  if (uses) for (const site of sites) reader.onUntraced(site);
  return learned;
}
