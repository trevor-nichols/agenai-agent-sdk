// ------------------------------------------------------------------------------------------------
//                ambientClaudeTokens.ts - What Claude Code's token requests send of its secure storage's secrets
// ------------------------------------------------------------------------------------------------
// Claude Code re-encodes stored secrets when it asks for tokens, as releases 2.1.328 and 2.1.332 build the requests:
// - its bundled MCP SDK authenticates an MCP client by the server's metadata, with `Authorization: Basic` and `btoa` of
//   `client_id:client_secret`, or a `client_secret` form field, and sends a refresh token as a `refresh_token` form field.
//   The client is the registered one (an `mcpOAuth` entry, served only with its own non-empty `clientId`) or the
//   configured one (a server's `oauth.clientId`, with the `mcpOAuthClientConfig` secret Claude filed under that server's
//   name, `|`, and a digest of its configuration);
// - cross-app access sends the configured client's secret to the MCP authorization server as Basic over both parts
//   `encodeURIComponent`-encoded, or as form fields; the identity provider's secret (`mcpXaaIdpConfig`, keyed by issuer)
//   with the settings' `xaaIdp.clientId`, which may be empty, through the SDK again, or as a form field; the cached ID token
//   as `subject_token`;
// - the enterprise gateway's `idpRefreshToken`, and 2.1.332's hybrid gateway grant's `refreshToken` and its gateway sign-in's
//   `idpRefreshToken` (`hybridGatewayAuth`), go as form fields.
// A registered secret pairs with its own client ID. A configured secret pairs with every configured client ID of the server name
// its key gives, from every loader and every candidate definition, never by the digest: which configuration Claude digested is
// not the provider's to know. A key that gives no name pairs with every configured client ID. Only an SSE or HTTP definition
// configures a client: Claude's schema gives no other server type an `oauth` member (2.1.328 byte 284057091). `btoa` takes each code unit as one byte and throws above U+00FF,
// and `encodeURIComponent` throws on a lone surrogate: Claude then sends no such Basic, and none is learned.

import { ambientJsonSecrets, ambientRecord, type AmbientJson } from './ambientReader.js';
import { claudeCodeFormCredentialForms, claudeCodeLearnedForms, type ClaudeCodeLearnedValue } from './credentialVariables.js';
import { nativeRecord, nativeString, type NativeRecord } from './sdk/contracts.js';

/** The OAuth client IDs Claude Code's configuration names: each MCP server's configured client IDs by server name, and each `xaaIdp`. */
export interface ClaudeCodeOAuthClients {
  readonly servers: ReadonlyMap<string, ReadonlySet<string>>;
  readonly identityProviders: readonly Readonly<{ issuer: string; clientId: string }>[];
}

/** The server types Claude Code's schema gives an OAuth client: SSE, and HTTP under either of its names. */
const OAUTH_TYPES: ReadonlySet<unknown> = new Set(['sse', 'http', 'streamable-http']);

/** Records a server definition's configured OAuth client ID under the server's name. */
export function claudeCodeAddOAuthClient(clients: Map<string, Set<string>>, name: string, config: NativeRecord | undefined): void {
  if (!OAUTH_TYPES.has(config?.type)) return;
  const id = nativeString(nativeRecord(config?.oauth).clientId);
  if (id) (clients.get(name) ?? clients.set(name, new Set()).get(name)!).add(id);
}

/** The server name a store key gives: its text before the final `|`, when 16 hex digits (either case) follow; else undefined. */
const serverOf = (key: string) => /^([\s\S]*)\|[0-9a-fA-F]{16}$/u.exec(key)?.[1];

/** The client IDs a configured-client secret filed under `key` pairs with. */
function partners(servers: ClaudeCodeOAuthClients['servers'], key: string): readonly string[] {
  const name = serverOf(key);
  return name === undefined ? [...servers.values()].flatMap((ids) => [...ids]) : [...servers.get(name) ?? []];
}

const sdkBasic = (id: string) => (secret: string): string[] => {
  try { return [btoa(`${id}:${secret}`)]; } catch { return []; }
};
const crossAppBasic = (id: string) => (secret: string): string[] => {
  try { return [Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString('base64')]; } catch { return []; }
};

/** The key Claude Code stores an identity provider's entries under: its issuer without trailing slashes on the path, the host in lower case. */
function issuerKey(issuer: string): string {
  try {
    const url = new URL(issuer);
    url.pathname = url.pathname.replace(/\/+$/u, '');
    url.host = url.host.toLowerCase();
    return url.toString();
  } catch {
    return issuer.replace(/\/+$/u, '');
  }
}

const records = (value: unknown) => Object.entries(ambientRecord(value) ?? {})
  .flatMap(([key, entry]) => { const record = ambientRecord(entry); return record ? [[key, record] as const] : []; });

/** Every spelling Claude Code's token requests send of the secure storage's client secrets, refresh tokens and ID tokens. */
export function claudeCodeTokenRequestSpellings(storage: AmbientJson, clients: ClaudeCodeOAuthClients): ClaudeCodeLearnedValue[] {
  const learned: ClaudeCodeLearnedValue[] = [];
  for (const [, record] of records(storage.mcpOAuth)) {
    const secret = ambientJsonSecrets('claude.secureStorage.clientSecret', record, 'clientSecret');
    const id = record.clientId;
    learned.push(...claudeCodeFormCredentialForms(secret), ...claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.refreshToken', record, 'refreshToken')));
    if (typeof id === 'string' && id) learned.push(...claudeCodeLearnedForms(secret.slice(0, 1), sdkBasic(id)));
  }
  for (const [key, record] of records(storage.mcpOAuthClientConfig)) {
    const secret = ambientJsonSecrets('claude.secureStorage.clientSecret', record, 'clientSecret');
    learned.push(...claudeCodeFormCredentialForms(secret));
    for (const id of partners(clients.servers, key)) {
      learned.push(...claudeCodeLearnedForms(secret.slice(0, 1), sdkBasic(id)), ...claudeCodeLearnedForms(secret.slice(0, 1), crossAppBasic(id)));
    }
  }
  for (const [key, record] of records(storage.mcpXaaIdpConfig)) {
    const secret = ambientJsonSecrets('claude.secureStorage.clientSecret', record, 'clientSecret');
    learned.push(...claudeCodeFormCredentialForms(secret));
    for (const { clientId } of clients.identityProviders.filter(({ issuer }) => issuerKey(issuer) === key)) {
      learned.push(...claudeCodeLearnedForms(secret.slice(0, 1), sdkBasic(clientId)));
    }
  }
  for (const [, record] of records(storage.mcpXaaIdp)) learned.push(...claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.idToken', record, 'idToken')));
  const gateway = ambientRecord(storage.enterpriseGateway);
  const grant = ambientRecord(storage.hybridGatewayIdp);
  const hybrid = ambientRecord(storage.hybridGatewayAuth);
  return [...learned, ...claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.idpRefreshToken', gateway, 'idpRefreshToken')),
    ...claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.refreshToken', grant, 'refreshToken')),
    ...claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.idpRefreshToken', hybrid, 'idpRefreshToken'))];
}
