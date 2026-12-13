// ------------------------------------------------------------------------------------------------
//                ambientClaudeLogin.ts - Claude Code's own sign-in stores, learned by their credential fields (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude Code keeps its sign-ins in its secure storage: on macOS the login keychain's item, else (and
// whenever that item is absent) `.credentials.json` in CLAUDE_SECURESTORAGE_CONFIG_DIR (blank:
// `~/.claude`), else in CLAUDE_CONFIG_DIR, else `~/.claude`. A build without a keychain keeps its device
// keys in `~/.claude/.device-keys.json`, and a host that manages Claude's provider may hand it a launch
// environment in the file CLAUDE_CODE_HOST_CREDS_FILE names, which Claude reads again whenever the host
// refreshes. Each file is learned on every route by its credential fields, as Claude's own writers
// define them (tests/support/releases/2.1.328/ambient-stores.json pins the writers, and
// tests/ambientWriters.test.ts fails on a field classified nowhere below), never by its configuration:
// MCP server names and URLs, client ids, issuers, scopes and tiers stay ordinary text. A field the
// classification lacks, at any depth the reader walks (a record's, a map entry's, `discoveryState`'s), or
// a configuration value holding more than a value or a list of values (a gateway pin's entry, too), is
// learned at the floor, every string in it, until it is classified, and makes protection partial: fail
// closed, never judged by its name. The keychain items are never read, and on macOS are untraced
// whenever the session may use what they hold. This walk covers these three
// files only; the libraries' stores (ambientAws.ts, ambientGoogle.ts, ambientAzure.ts) are read by the
// fields each library's own code reads as credentials.

import { createPrivateKey } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

import { ambientFlag, ambientHome, ambientJson, ambientJsonSecrets, ambientPath, ambientRecord, ambientText, type AmbientJson, type ClaudeCodeAmbientReader } from './ambientReader.js';
import { claudeCodeTokenRequestSpellings, type ClaudeCodeOAuthClients } from './ambientClaudeTokens.js';
import { copyCredentialFieldSpelling } from './credentialSpellings.js';
import { claudeCodeEnvironmentSecrets } from './credentialUrls.js';
import {
  type ClaudeCodeLearnedValue, claudeCodeLearnedForms, claudeCodeLearnedText, CLAUDE_CODE_SECURE_STORAGE_SECRET_FIELDS,
  claudeCodeIsSecureStorageSecret, claudeCodeSecureStorageSource,
} from './credentialVariables.js';

/**
 * What a field holds: `secret`, every string in it a credential; `privateKey`, a base64 DER PKCS#8 key; `environment`, variables learned
 * as Claude's launch environment is; `record` and `map`, fields of their own, or entries keyed by name, each a record; `configuration`,
 * a value or a list of values, never learned; `pins`, entries keyed by host, each such a value.
 */
export type ClaudeCodeLoginFieldKind = 'secret' | 'privateKey' | 'environment' | 'record' | 'map' | 'configuration' | 'pins';
type Fields = Readonly<Partial<Record<ClaudeCodeLoginFieldKind, readonly string[]>>>;

/**
 * The secure storage document: every field the writers of each release with a census record (2.1.328, 2.1.332) put in it, by kind,
 * and the legacy `slackTag` section an earlier release wrote, which 2.1.325 to 2.1.332 still read (dropping only its `lastBinding`):
 * its `session` is a credential, and its `lastBinding`, whose writer no installed release has, is learned as one. `gatewayTrust` and
 * `gatewayAllowlistEntries` are keyed by gateway host, a TLS fingerprint or an allowlist entry each. 2.1.332's organization sign-in
 * keeps `hybridOauth`, its gateway's sign-in `hybridGatewayAuth` and its identity provider's grant `hybridGatewayIdp`, whose `bearer`
 * is the token the gateway takes.
 */
export const CLAUDE_CODE_SECURE_STORAGE_FIELDS: Fields = Object.freeze({
  secret: CLAUDE_CODE_SECURE_STORAGE_SECRET_FIELDS,
  privateKey: ['privateKeyPkcs8B64'],
  record: ['claudeAiOauth', 'designOauth', 'cloudSessionsOauth', 'enterpriseGateway', 'discoveryState', 'slackTag', 'hybridOauth', 'hybridGatewayAuth',
    'hybridGatewayIdp', 'binding'],
  map: ['mcpOAuth', 'mcpOAuthClientConfig', 'mcpXaaIdp', 'mcpXaaIdpConfig', 'coworkRemoteDevice'],
  configuration: ['expiresAt', 'refreshTokenExpiresAt', 'scopes', 'scope', 'subscriptionType', 'subscriptionTypeSource', 'subscriptionTypeVerifiedAt',
    'rateLimitTier', 'clientId', 'accountUuid', 'organizationUuid', 'loginEnded', 'standalone', 'accountEmail', 'organizationName', 'url',
    'tokenEndpoint', 'revocationEndpoint', 'email', 'vouchedAtLogin', 'serverName', 'serverUrl', 'issuer', 'redirectUri', 'stepUpScope',
    'authorizationServerUrl', 'oauthMetadataFound', 'authServerMetadataUrl', 'xaaPinned', 'resourceMetadataUrl',
    'tokenlessRejectedAt', 'registrationNotOfferedAt', 'rowPk', 'trustedDeviceEnrolledAfterRefusalAtMs', 'cloudSessionsSignInEnded',
    'oauthEnvironment', 'emailAddress', 'gatewayUrl', 'authorizationUrl', 'tokenUrl', 'resource', 'bearerTokenType', 'bearerExpiresAt', 'receivedAt',
    'signedInAt', 'settingsFetchedAt', 'grantedScopes', 'signedInAs'],
  pins: ['gatewayTrust', 'gatewayAllowlistEntries'],
});

/** The device-key file: each account's key under `keys`. */
export const CLAUDE_CODE_DEVICE_KEY_FIELDS: Fields = Object.freeze({ map: ['keys'], privateKey: ['privateKeyPkcs8B64'], configuration: ['rowPk'] });

/** The host's credentials file, as Claude's reader parses it. */
export const CLAUDE_CODE_HOST_CREDS_FIELDS: Fields = Object.freeze({ environment: ['env'], configuration: ['expiresAt', 'pid', 'procStart'] });

const kinds = (fields: Fields): ReadonlyMap<string, ClaudeCodeLoginFieldKind> =>
  new Map(Object.entries(fields).flatMap(([kind, names]) => names.map((name) => [name, kind as ClaudeCodeLoginFieldKind] as const)));
const STORAGE = kinds(CLAUDE_CODE_SECURE_STORAGE_FIELDS);
const DEVICE_KEYS = kinds(CLAUDE_CODE_DEVICE_KEY_FIELDS);
const HOST_CREDS = kinds(CLAUDE_CODE_HOST_CREDS_FIELDS);

/** Every string in a value, at any depth. */
function leafSecrets(source: 'claude.login.unclassified' | ReturnType<typeof claudeCodeSecureStorageSource>, owner: object,
  key: string, value: unknown): readonly ClaudeCodeLearnedValue[] {
  if (typeof value === 'string') return ambientJsonSecrets(source, owner, key);
  return value !== null && typeof value === 'object'
    ? Object.entries(value).flatMap(([name, entry]) => leafSecrets(source, value, name, entry)) : [];
}
const isObject = (value: unknown) => value !== null && typeof value === 'object';
/** A configuration value deeper than a value or a list of values: a shape the classification lacks. */
const deeper = (value: unknown) => isObject(value) && (!Array.isArray(value) || value.some(isObject));

/** A device key as Claude stores it, and the PEM a tool converting it prints: PKCS#8, and SEC1 (`openssl ec`) or PKCS#1 (`openssl rsa`). */
function privateKey(owner: AmbientJson, name: string): ClaudeCodeLearnedValue[] {
  const [stored, ...written] = ambientJsonSecrets('claude.device.privateKeyPkcs8B64', owner, name);
  if (!stored) return [];
  try {
    const key = createPrivateKey({ key: Buffer.from(claudeCodeLearnedText(stored), 'base64'), format: 'der', type: 'pkcs8' });
    const legacy = key.asymmetricKeyType === 'ec' ? 'sec1' : key.asymmetricKeyType === 'rsa' ? 'pkcs1' : undefined;
    const pems = [key.export({ type: 'pkcs8', format: 'pem' }).toString(), ...(legacy ? [key.export({ type: legacy, format: 'pem' }).toString()] : [])];
    return [...claudeCodeLearnedForms([stored], () => pems), ...written];
  } catch {
    return [stored, ...written];
  }
}


/** An environment's credentials, as the provider learns Claude's launch environment's (environment.ts). */
function environment(value: unknown): readonly ClaudeCodeLearnedValue[] {
  const fields = ambientRecord(value);
  const env = Object.fromEntries(Object.entries(fields ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  for (const name of Object.keys(env)) copyCredentialFieldSpelling(fields, env, name);
  return claudeCodeEnvironmentSecrets(env);
}

/**
 * Every credential `record` holds by `table`'s kinds; a field the table lacks, or a configuration value shaped deeper than its kind, is
 * learned at the floor, and `unclassified`.
 */
function fieldSecrets(record: AmbientJson, table: ReadonlyMap<string, ClaudeCodeLoginFieldKind>, found: { learned: ClaudeCodeLearnedValue[]; unclassified: boolean }) {
  for (const [key, value] of Object.entries(record)) {
    const kind = table.get(key);
    const values = kind === 'pins' && isObject(value) && !Array.isArray(value) ? Object.values(value) : [value];
    if (kind === undefined || ((kind === 'configuration' || kind === 'pins') && values.some(deeper))) {
      found.unclassified = true;
      found.learned.push(...leafSecrets('claude.login.unclassified', record, key, value));
    } else if (kind === 'secret' && claudeCodeIsSecureStorageSecret(key)) {
      found.learned.push(...leafSecrets(claudeCodeSecureStorageSource(key), record, key, value));
    }
    else if (kind === 'privateKey') found.learned.push(...privateKey(record, key));
    else if (kind === 'environment') found.learned.push(...environment(value));
    const entries = kind === 'record' ? [value] : kind === 'map' ? Object.values(ambientRecord(value) ?? {}) : [];
    for (const entry of entries) {
      const fields = ambientRecord(entry);
      if (fields) fieldSecrets(fields, table, found);
    }
  }
}

/**
 * On macOS Claude keeps its secure storage in the login keychain and reads it before the file. The provider never reads the keychain,
 * so whenever the session may use a credential it holds (`uses`: Claude's sign-in, a remote MCP server's OAuth
 * tokens, a plugin's sensitive options) it is untraced; bare mode never reads it.
 */
export function claudeCodeKeychainUntraced(reader: ClaudeCodeAmbientReader, uses: boolean): void {
  if (uses && process.platform === 'darwin' && !ambientFlag(reader.env.CLAUDE_CODE_SIMPLE)) reader.onUntraced('claude:keychain');
}

/** Where Claude keeps its secure storage's file, as it resolves the directory (`os.homedir()` for `~`). */
function secureStorageFile(reader: ClaudeCodeAmbientReader): string | undefined {
  const { env } = reader;
  const home = ambientHome(env, reader.accountHome);
  const claudeHome = home ? join(home, '.claude') : undefined;
  const named = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  const directory = named !== undefined ? named || claudeHome : env.CLAUDE_CONFIG_DIR ?? claudeHome;
  return directory === undefined ? undefined : ambientPath(reader, join(directory.normalize('NFC'), '.credentials.json'));
}

/**
 * Every credential Claude Code's own sign-in stores hold, on any route: the secure storage's file, with the spellings its token requests
 * send for the OAuth clients `clients` names (ambientClaudeTokens.ts), the device-key file, and the host's credentials file when the host
 * manages Claude's provider (then partial: the host may refresh it mid-turn); and the managed login's `primaryApiKey` in `global`, the
 * global config the reader read at the path Claude's own configuration selects (configurationFiles.ts).
 */
export async function claudeCodeLoginCredentials(reader: ClaudeCodeAmbientReader, clients: ClaudeCodeOAuthClients, global?: object): Promise<readonly ClaudeCodeLearnedValue[]> {
  const { env } = reader;
  const home = ambientHome(env, reader.accountHome);
  const host = ambientText(env.CLAUDE_CODE_HOST_CREDS_FILE);
  const managed = host !== undefined && isAbsolute(host) && ambientFlag(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST);
  const stores: [string | undefined, ReadonlyMap<string, ClaudeCodeLoginFieldKind>][] = [[secureStorageFile(reader), STORAGE],
    [home && join(home, '.claude', '.device-keys.json'), DEVICE_KEYS], [managed ? host : undefined, HOST_CREDS]];
  const found: { learned: ClaudeCodeLearnedValue[]; unclassified: boolean } = { learned: [], unclassified: false };
  for (const [path, table] of stores) {
    const document = path && await ambientJson(reader, path);
    if (path && table === STORAGE) {
      if (document) reader.stores?.set(path, document);
      else reader.stores?.delete(path);
    }
    if (!document) continue;
    fieldSecrets(document, table, found);
    if (table === STORAGE) found.learned.push(...claudeCodeTokenRequestSpellings(document, clients));
  }
  if (found.unclassified) reader.onUntraced('ambient:unclassified');
  if (managed) reader.onUntraced('claude:host_creds_refresh');
  return [...found.learned, ...ambientJsonSecrets('global.primaryApiKey', global, 'primaryApiKey')];
}
