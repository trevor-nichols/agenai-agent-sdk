// ------------------------------------------------------------------------------------------------
//                ambientCredentials.ts - The credential stores Codex reads beyond its configuration and plugins - Dependencies: agentRoles, awsProfiles, dotenv, environmentsToml, googleCredentials, pluginServers, storeFields, storePaths
// ------------------------------------------------------------------------------------------------

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { findCodexAgentRoleFiles } from './agentRoles.js';
import { readCodexAwsCredentials } from './awsProfiles.js';
import { CODEX_AMBIENT_UNTRACED_SITES } from './credentialSources.js';
import { codexNativeText } from './credentialSpellings.js';
import { codexStoredValue, type CodexSchemePair, type CodexStoredValue } from './credentialValues.js';
import { parseCodexDotenv } from './dotenv.js';
import { parseCodexEnvironmentsToml } from './environmentsToml.js';
import { readCodexGoogleCredentials } from './googleCredentials.js';
import { codexAbortable, readCodexFileBytes, readCodexJsonFile, readCodexRemotePluginServers, readCodexTextFile, type CodexPluginServers } from './pluginServers.js';
import {
  codexAuthLogin, codexAuthSecrets, codexGatewaySecrets, codexIdentityClaimValues, codexJsonValues, codexOAuthSecrets, codexPemFileKeys, type CodexStoreLiterals,
} from './storeFields.js';
import { codexStorePath } from './storePaths.js';

export interface CodexAmbientScope {
  /** The environment Codex receives. */
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly codexHome: string;
  /** The working directory Codex runs in, against which it and its libraries resolve a relative store path. */
  readonly cwd?: string;
  /** With an API key the provider supplies the login itself, which Codex keeps in memory. */
  readonly apiKey?: boolean;
}

/** A store Codex reads a credential from again while it runs, so it is read before each turn. */
export type CodexCredentialStore =
  | Readonly<{ path: string; kind: 'auth' | 'oauth' | 'gateway' | 'environments' }>
  | Readonly<{ path: string; kind: 'text'; key: 'azureFederatedToken' | 'openaiIdentityToken' }>
  | Readonly<{ kind: 'aws'; env: Readonly<Record<string, string | undefined>>; cwd?: string }>
  | Readonly<{ kind: 'google'; env: Readonly<Record<string, string | undefined>>; configured: readonly string[]; cwd?: string; runsGcloud: boolean }>;

/** A store read again that left a file unread: what it did read, so the turn learns that and still says it. */
export class CodexPartialStoreRead extends Error {
  constructor(readonly values: readonly CodexStoredValue[], readonly schemes: readonly CodexSchemePair[] = [], readonly configured: readonly CodexStoredValue[] = []) {
    super('A credential store could not be read whole.');
  }
}

const STORE_NAMES: Readonly<Record<CodexCredentialStore['kind'], string>> = {
  auth: "Codex's login", oauth: "Codex's MCP OAuth tokens", gateway: "Codex's gateway OAuth tokens", text: 'a token file',
  aws: 'the AWS credentials', google: 'the Google Cloud credentials', environments: 'environments.toml',
};
/** What a store is called where a read of it failed. */
export const codexCredentialStoreName = (store: CodexCredentialStore) => STORE_NAMES[store.kind];

export interface CodexAmbientCredentials {
  /**
   * Every credential the stores hold, learned whole at the literal rule's floor, as stored: a raw stored token
   * shaped like reference syntax (`${NAME}`, `Bearer ${NAME}`) is still a token.
   */
  readonly values: readonly CodexStoredValue[];
  /** Credentials a settings file Codex reads holds as configured text, where reference syntax is a reference. */
  readonly configured: readonly CodexStoredValue[];
  /** Credential fields a settings file Codex reads documents, configured text learned at any length. */
  readonly documented: readonly CodexStoredValue[];
  /** Each store value a header rule read a scheme in, with the token it read (the held-prefix threshold's measure). */
  readonly schemes: readonly CodexSchemePair[];
  /** Stores only Codex can read, or credentials it obtains at run time, by census site. */
  readonly untraced: readonly string[];
  readonly stores: readonly CodexCredentialStore[];
  /** The remote plugins Codex has cached, read again before each turn. */
  readonly remotePlugins?: CodexPluginServers;
  /** The variables Codex sets from `CODEX_HOME/.env` over the environment it was given; the stores read with them. */
  readonly environment: Readonly<Record<string, string>>;
}

/** Until the opening has read Codex's plugins and stores, what they would cover counts as unseen. */
export const CODEX_STORES_UNREAD = 'credential stores (unread)';
/** A store read before a turn failed, so credentials Codex refreshed since may stay unreplaced. */
export const CODEX_CREDENTIAL_STORES_NOT_REREAD = 'codex_credential_stores_not_reread';
const AWS_PROVIDERS = new Set(['amazon-bedrock', 'amazon-bedrock-runtime']);

function record(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
const present = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/**
 * A store's credentials as its kind's reader reads them, with the fields its format documents apart, which keep any
 * length, and the scheme pairs its header rules read.
 */
export async function readCodexStoreCredentials(store: CodexCredentialStore, signal: AbortSignal): Promise<Readonly<{
  values: readonly CodexStoredValue[]; configured: readonly CodexStoredValue[]; documented: readonly CodexStoredValue[]; schemes: readonly CodexSchemePair[];
}>> {
  if (store.kind === 'google') {
    const read = await readCodexGoogleCredentials(store.env, store.configured, store.cwd, signal, { runsGcloud: store.runsGcloud });
    if (read.unread) throw new CodexPartialStoreRead(read.values, read.schemes, read.configured);
    return { values: read.values, configured: read.configured, documented: [], schemes: read.schemes };
  }
  if (store.kind !== 'environments') return { values: await readCodexCredentialStore(store, signal), configured: [], documented: [], schemes: [] };
  // Codex's own settings file: configured text, unlike the raw tokens every other store holds.
  const parsed = parseCodexEnvironmentsToml(await readCodexTextFile(store.path, signal) ?? '');
  if (parsed.unread) throw new CodexPartialStoreRead([], parsed.schemes, [...parsed.inferred, ...parsed.documented]);
  return { values: [], configured: parsed.inferred, documented: parsed.documented, schemes: parsed.schemes };
}

/** A store's credentials as its kind's library reads them. */
export async function readCodexCredentialStore(store: CodexCredentialStore, signal: AbortSignal): Promise<readonly CodexStoredValue[]> {
  if (store.kind === 'environments') {
    const { values, documented } = await readCodexStoreCredentials(store, signal);
    return [...values, ...documented];
  }
  const whole = (read: Readonly<{ values: readonly CodexStoredValue[]; unread: boolean }>) => {
    if (read.unread) throw new CodexPartialStoreRead(read.values);
    return read.values;
  };
  if (store.kind === 'aws') return whole(await readCodexAwsCredentials(store.env, store.cwd, signal));
  if (store.kind === 'google') {
    const read = await readCodexGoogleCredentials(store.env, store.configured, store.cwd, signal, { runsGcloud: store.runsGcloud });
    return whole({ values: [...read.values, ...read.configured], unread: read.unread });
  }
  if (store.kind === 'text') {
    const text = await readCodexTextFile(store.path, signal);
    return text === undefined ? [] : [codexStoredValue(codexNativeText(store.key, text))];
  }
  const literals: CodexStoreLiterals = new WeakMap();
  const file = await readCodexJsonFile(store.path, signal, literals);
  if (store.kind === 'auth') return authValues(file, literals);
  if (store.kind === 'gateway') return codexJsonValues('gatewayStore', codexGatewaySecrets(file), literals);
  return codexJsonValues('oauthStore', codexOAuthSecrets(file), literals);
}

function authValues(file: unknown, literals: CodexStoreLiterals): CodexStoredValue[] {
  return [
    ...codexJsonValues('authStore', codexAuthSecrets(file), literals),
    ...codexIdentityClaimValues(file),
  ];
}

/** The model providers a route can use: the configured one (Codex's default is `openai`) and each profile's. */
function selectedProviders(config: Readonly<Record<string, unknown>>): readonly string[] {
  const named = [config.model_provider, ...Object.values(record(config.profiles)).map((profile) => record(profile).model_provider)];
  return [...new Set(named.map((name) => typeof name === 'string' ? name : 'openai'))];
}

/** Whether a route can use the AWS chain: only the Bedrock built-ins, as Codex refuses an `aws` table elsewhere. */
export function codexSelectsAwsChain(config: Readonly<Record<string, unknown>>): boolean {
  return selectedProviders(config).some((name) => AWS_PROVIDERS.has(name));
}

/**
 * What a launched Codex reads beyond `config.toml` and its plugins, each store learned whole, whichever entry a route
 * would select, with the environment `CODEX_HOME/.env` sets over the one Codex was given: its own login
 * (`auth.json`), MCP OAuth tokens (`.credentials.json`), model-provider gateway
 * OAuth tokens (`secrets/gateway_oauth.json`), the AWS chain's files, token files and token caches, each Google Cloud
 * file Codex may hand to `gcloud` and the files those name, each OTLP exporter's TLS client key, an OpenAI workload
 * identity token file, an Azure federated token file, and the remote plugins Codex has cached. Keyring stores and the encrypted secrets beside them, helper
 * commands, logins Codex turns into credentials at run time, credentials the AWS chain or `gcloud` mint, and the
 * remote plugins only Codex's memory lists, and agent role files, are untraced.
 */
export async function readCodexAmbientCredentials(
  scope: CodexAmbientScope,
  config: Readonly<Record<string, unknown>>,
  plugins: CodexPluginServers | undefined,
  signal: AbortSignal,
): Promise<CodexAmbientCredentials> {
  const values: CodexStoredValue[] = [];
  const configured: CodexStoredValue[] = [];
  const documented: CodexStoredValue[] = [];
  const schemes: CodexSchemePair[] = [];
  const untraced = new Set<string>();
  const stores: CodexCredentialStore[] = [];
  /** The raw forms Codex's own JSON stores hold of their values. */
  const literals: CodexStoreLiterals = new WeakMap();
  const { codexHome, cwd } = scope;
  /** A store the provider cannot read leaves its site unseen; only an abort ends the whole read. */
  const readStore = async <T>(site: string, read: () => Promise<T>, unreadSite = `${site} (unread)`): Promise<T | undefined> => {
    try {
      return await read();
    } catch (error) {
      if (signal.aborted) throw error;
      untraced.add(unreadSite);
      return undefined;
    }
  };
  // Codex sets these in its own environment before it reads anything else.
  const dotenv = await readStore('CODEX_HOME/.env', () => readCodexFileBytes(join(codexHome, '.env'), signal));
  const environment = dotenv === undefined ? {} : parseCodexDotenv(dotenv, scope.env);
  const env = { ...scope.env, ...environment };

  const authStore = typeof config.cli_auth_credentials_store === 'string' ? config.cli_auth_credentials_store : 'file';
  let backend = authStore === 'keyring' || authStore === 'auto';
  if (authStore === 'file' || authStore === 'auto') {
    const store: CodexCredentialStore = { path: join(codexHome, 'auth.json'), kind: 'auth' };
    const auth = await readStore('auth.json', () => readCodexJsonFile(store.path, signal, literals), CODEX_AMBIENT_UNTRACED_SITES.authFile);
    values.push(...authValues(auth, literals));
    stores.push(store);
    const login = codexAuthLogin(auth);
    backend ||= login.backend;
    if (login.derived) untraced.add(login.derived === 'agent identity' ? CODEX_AMBIENT_UNTRACED_SITES.agentIdentity : CODEX_AMBIENT_UNTRACED_SITES.personalAccessToken);
  }
  if (authStore === 'keyring' || authStore === 'auto') untraced.add(authStore === 'auto' ? CODEX_AMBIENT_UNTRACED_SITES.authAuto : CODEX_AMBIENT_UNTRACED_SITES.authKeyring);
  if (authStore === 'ephemeral' && !scope.apiKey) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.authEphemeral);
  // Codex loads a personal access token or agent identity from the variable, ahead of any stored login.
  if (present(env.CODEX_ACCESS_TOKEN)) {
    backend = true;
    untraced.add(CODEX_AMBIENT_UNTRACED_SITES.exchangedAccessToken);
  }
  const features = record(config.features);
  const remotePlugins = await readStore('features.remote_plugin', () => readCodexRemotePluginServers(codexHome, signal));
  if (backend && features.remote_plugin !== false && features.plugins !== false) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.remotePlugin);

  const oauthStore = typeof config.mcp_oauth_credentials_store === 'string' ? config.mcp_oauth_credentials_store : 'auto';
  if (oauthStore === 'file' || oauthStore === 'auto') {
    const store: CodexCredentialStore = { path: join(codexHome, '.credentials.json'), kind: 'oauth' };
    values.push(...codexJsonValues('oauthStore', codexOAuthSecrets(await readStore('.credentials.json', () => readCodexJsonFile(store.path, signal, literals))), literals));
    stores.push(store);
  }
  const servers = [...Object.values(record(config.mcp_servers)).map(record), ...(plugins?.codex ?? []).map(({ server }) => server),
    ...(plugins?.agent ?? []).map(({ server }) => server)];
  if (oauthStore !== 'file' && servers.some((server) => oauthCapable(server, env))) untraced.add(oauthStore === 'auto' ? CODEX_AMBIENT_UNTRACED_SITES.oauthAuto : oauthStore === 'keyring' ? CODEX_AMBIENT_UNTRACED_SITES.oauthKeyring : `mcp_oauth_credentials_store (${oauthStore})`);
  if (Object.keys(record(record(config.mcp_enterprise_managed_auth).idp)).length > 0) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.exchangedEnterprise);

  const chain = await readStore('model_providers.*.aws', () => readCodexAwsCredentials(env, cwd, signal));
  values.push(...chain?.values ?? []);
  stores.push({ kind: 'aws', env, cwd });
  const selected = selectedProviders(config);
  for (const name of selected.filter((provider) => AWS_PROVIDERS.has(provider))) {
    const aws = record(record(record(config.model_providers)[name]).aws);
    if (aws.credential_export != null || aws.auth_refresh != null) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.awsCommand);
    if (chain?.dynamic) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.awsRuntime);
  }
  if (chain?.unread) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.awsUnread);

  const providers = Object.values(record(config.model_providers)).map(record);
  const configuredGoogle = providers.map((provider) => provider.credential_file).filter(present);
  const runsGcloud = selected.includes('gcp') || providers.some((provider) => provider.credential_file != null || provider.project_id != null || provider.location != null);
  const google = await readCodexGoogleCredentials(env, configuredGoogle, cwd, signal, { runsGcloud });
  values.push(...google.values);
  configured.push(...google.configured);
  schemes.push(...google.schemes);
  stores.push({ kind: 'google', env, configured: configuredGoogle, cwd, runsGcloud });
  if (google.unread) untraced.add('model_providers.*.credential_file (unread)');
  if (google.secureConnect) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.secureConnect);
  for (const name of selected) {
    const provider = record(record(config.model_providers)[name]);
    if (name !== 'gcp' && provider.project_id == null && provider.location == null) continue;
    if (!present(provider.credential_file)) untraced.add(name === 'gcp' ? CODEX_AMBIENT_UNTRACED_SITES.gcloudDefault : CODEX_AMBIENT_UNTRACED_SITES.gcloud);
  }

  // Model-provider gateway OAuth tokens Codex stores under the file store, refreshed as it runs.
  const gateway: CodexCredentialStore = { path: join(codexHome, 'secrets', 'gateway_oauth.json'), kind: 'gateway' };
  values.push(...await readStore('secrets/gateway_oauth.json', () => readCodexCredentialStore(gateway, signal)) ?? []);
  stores.push(gateway);
  // Codex's encrypted secrets beside it, whose key the keyring holds.
  const secrets = await codexAbortable(readdir(join(codexHome, 'secrets')), signal).catch((error: unknown) => {
    if (signal.aborted) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') untraced.add('secrets/*.age (unread)');
    return [] as string[];
  });
  if (secrets.some((name) => name.endsWith('.age'))) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.encryptedSecrets);
  // The execution environments Codex's exec-server reads as it starts, and again as it lists connectors.
  const environmentsStore: CodexCredentialStore = { path: join(codexHome, 'environments.toml'), kind: 'environments' };
  const environments = await readStore('environments.toml', () => readCodexTextFile(environmentsStore.path, signal), CODEX_AMBIENT_UNTRACED_SITES.environmentsFile);
  stores.push(environmentsStore);
  const parsedEnvironments = environments === undefined ? undefined : parseCodexEnvironmentsToml(environments);
  if (parsedEnvironments?.unread) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.environmentsFile);
  configured.push(...parsedEnvironments?.inferred ?? []);
  documented.push(...parsedEnvironments?.documented ?? []);
  schemes.push(...parsedEnvironments?.schemes ?? []);
  // Agent role files, each a configuration layer Codex gives the subagents of its role.
  const roles = await findCodexAgentRoleFiles(config, codexHome, cwd, signal);
  if (roles.found) untraced.add(CODEX_AMBIENT_UNTRACED_SITES.agentRoles);
  if (roles.unread) untraced.add('agents/*.toml (unread)');
  // Each OTLP exporter's TLS client key, which Codex reads into its TLS identity as it starts.
  for (const exporter of ['exporter', 'trace_exporter', 'metrics_exporter'].flatMap((name) => Object.values(record(record(config.otel)[name])).map(record))) {
    const key = record(exporter.tls)['client-private-key'];
    if (!present(key)) continue;
    const text = await readStore('otel.*.*.tls.client-private-key', () => readCodexTextFile(codexStorePath(key, env, cwd), signal));
    // Codex's exporter reads the private-key block of a file that may hold its certificate too.
    if (text) values.push(...codexPemFileKeys(text).map((value) => codexStoredValue(codexNativeText('otlpPrivateKey', value))));
  }
  // A federated token file Codex names among its credentials, which its issuer rotates.
  const federated = env.AZURE_FEDERATED_TOKEN_FILE?.trim();
  if (federated) {
    const store: CodexCredentialStore = { path: codexStorePath(federated, env, cwd), kind: 'text', key: 'azureFederatedToken' };
    values.push(...await readStore('AZURE_FEDERATED_TOKEN_FILE', () => readCodexCredentialStore(store, signal)) ?? []);
    stores.push(store);
  }
  const identityFile = env.OPENAI_IDENTITY_TOKEN_FILE?.trim();
  if (identityFile) {
    const store: CodexCredentialStore = { path: codexStorePath(identityFile, env, cwd), kind: 'text', key: 'openaiIdentityToken' };
    values.push(...await readStore('OPENAI_IDENTITY_TOKEN_FILE', () => readCodexCredentialStore(store, signal)) ?? []);
    stores.push(store);
    untraced.add(CODEX_AMBIENT_UNTRACED_SITES.exchangedIdentity);
  }
  // Since 0.172.0 the subject token can come from a SPIFFE Workload API instead, which only Codex asks.
  if (env.OPENAI_IDENTITY_TOKEN_SOURCE?.trim() === 'spiffe') untraced.add(CODEX_AMBIENT_UNTRACED_SITES.spiffe);
  return { values, configured, documented, schemes, untraced: [...untraced], stores, environment, ...(remotePlugins ? { remotePlugins } : {}) };
}

/**
 * An HTTP MCP server with no static authorization is one Codex may hold OAuth tokens for: a bearer variable, or an
 * `Authorization` header, counts only when Codex would send it, a variable set and not blank.
 */
function oauthCapable(server: Readonly<Record<string, unknown>>, env: Readonly<Record<string, string | undefined>>): boolean {
  if (typeof server.url !== 'string' || server.bearer_token_env_var !== undefined && server.bearer_token_env_var !== null) return false;
  const authorization = (name: string) => name.toLowerCase() === 'authorization';
  if ([server.http_headers, server.headers].some((map) => Object.keys(record(map)).some(authorization))) return false;
  return !Object.entries(record(server.env_http_headers)).some(([name, variable]) => authorization(name) && typeof variable === 'string' && present(env[variable]));
}
