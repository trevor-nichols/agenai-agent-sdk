// ------------------------------------------------------------------------------------------------
//                stores.ts - The credential files OpenCode and its bundled Claude agent SDK read on their own (item 6, D59) - Dependencies: boundedFile, json
// ------------------------------------------------------------------------------------------------

import { join, resolve } from 'node:path';

import { listOpenCodeSubdirectoriesBounded, readOpenCodeFileBounded } from '../boundedFile.js';
import type { OpenCodeProcessContext } from '../configurationContext.js';
import type { OpenCodeCredentialObservation } from '../credentialSources.js';
import { openCodeFormSpelling } from '../credentialUrls.js';
import { openCodeClaudeDeviceKeyValues, openCodeClaudeStoreValues } from './claudeStore.js';
import { openCodeClaudeConfigurationDirectories, openCodeClaudeStoreFiles, type OpenCodeClaudeStore } from './claudeLocations.js';
import { openCodeEnvironmentCredentials } from './environment.js';
import { openCodeJsonLeaves, openCodeJsonParsed, openCodeJsonRecord as record, openCodeJsonStrings as strings, openCodeWithJsonSpellings,
  openCodeJsonEntries, openCodeJsonHeaders } from './json.js';
import { openCodeServiceGlobalRoot } from './serviceConfiguration.js';
import { OPENCODE_AMBIENT_CACHE_FILES, OPENCODE_AMBIENT_FILE_BYTES, type OpenCodeAmbientCredentials, type OpenCodeServiceRecord } from './types.js';

/**
 * Claude Code's settings naming a command whose output is a credential, its own list (2.1.325's credential helpers, which
 * the bundled agent SDK's settings schema shares): the command is ordinary text, and what it prints no file holds.
 */
export const OPENCODE_CLAUDE_CREDENTIAL_HELPERS = Object.freeze(['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh',
  'otelHeadersHelper', 'proxyAuthHelper']);
/** Claude Code's managed settings on macOS and on Linux, both of which the agent SDK copies. */
const CLAUDE_MANAGED_SETTINGS = Object.freeze(['/Library/Application Support/ClaudeCode/managed-settings.json', '/etc/claude-code/managed-settings.json']);
/** The Kubernetes service account token Effect's cluster client reads. */
const CLUSTER_TOKEN = '/var/run/secrets/kubernetes.io/serviceaccount/token';
/** The files read at a fixed path whatever the environment says. */
export const OPENCODE_HOST_STORE_PATHS = Object.freeze([...CLAUDE_MANAGED_SETTINGS, CLUSTER_TOKEN]);
/** An MCP server's commands whose output is its headers or its environment (Claude Code's `headersHelper`, `envHelper`). */
const CLAUDE_MCP_HELPERS = Object.freeze(['headersHelper', 'envHelper']);
/** The length of the Ed25519 seed OpenCode 2.4.2 keeps as its machine identity; it refuses a key file of any other length. */
const HOME_KEY_BYTES = 32;

type Store = 'opencode-auth' | 'opencode-service' | OpenCodeClaudeStore;
/** The fields OpenCode's background service configuration holds that are no secret (`opencode service set`); any other is learned. */
const SERVICE_SETTINGS = new Set(['disabled', 'remote', 'remoteAccepted', 'hostname', 'port', 'cors']);
type Found = { observations: OpenCodeCredentialObservation[]; helpers: number; environments: Readonly<Record<string, string>>[];
  service?: Readonly<Record<string, string>>; serviceText?: string };
const helpers = (document: Readonly<Record<string, unknown>> | undefined, names: readonly string[]) => strings(names.map((name) => document?.[name])).length;
const environment = (map: unknown) => Object.fromEntries(Object.entries(record(map) ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));

/**
 * One store's credentials:
 * - OpenCode's earlier sign-in file (2.2.5's legacy `auth.json` schema, which it imports): an API key and its metadata
 *   by the literal rule (2.2.5 copies the metadata into its credential database, and the file can still be printed),
 *   OAuth's access and refresh tokens, a well-known provider's token (its `key` names a variable);
 * - OpenCode's background service configuration (`service.json` in its configuration directory, which `opencode service
 *   get password` prints): its password and the `Basic` token sent with it, its `env` by the literal rule and as the
 *   launch environment is read, the configuration that env names learned by the configuration routes
 *   (`serviceConfiguration.ts`), and any field but its settings, fail-closed;
 * - Claude Code's plaintext credentials (`.credentials.json`): every entry's credential fields, by the fields Claude
 *   Code's own writers give each section (`claudeStore.ts`), never its configuration; its device keys
 *   (`.device-keys.json`): each device's private key with its PEM forms;
 * - Claude Code's global configuration (`.claude.json` and its kind): its API key (`primaryApiKey`), and each MCP
 *   server's, global or a project's: `headers` by the literal header rule, `env` by the literal rule, a helper command untraced;
 * - Claude Code's settings: `env` by the literal rule and as the launch environment is read, a credential helper untraced.
 */
function storeCredentials(store: Store, document: unknown, found: Found): void {
  const file = record(document);
  if (store === 'opencode-auth') {
    for (const auth of Object.values(file ?? {}).map(record)) {
      const fields = auth?.type === 'api' ? ['key'] : auth?.type === 'oauth' ? ['access', 'refresh'] : auth?.type === 'wellknown' ? ['token'] : [];
      for (const field of fields) found.observations.push({ source: 'openCodeAuth', value: auth?.[field] });
      if (auth?.type === 'api') {
        found.observations.push(...openCodeJsonEntries('openCodeAuthMetadata', auth.metadata));
      }
    }
  } else if (store === 'opencode-service') {
    const password = strings([file?.password])[0];
    if (password) found.observations.push({ source: 'servicePassword', value: password },
      { source: 'serviceBasic', value: Buffer.from(`opencode:${password}`, 'utf8').toString('base64') });
    found.observations.push(...openCodeJsonEntries('serviceEnvironment', file?.env));
    if (file) found.service = environment(file.env);
    for (const [key, field] of Object.entries(file ?? {})) {
      if (SERVICE_SETTINGS.has(key) || key === 'password' || key === 'env') continue;
      for (const value of openCodeJsonLeaves(field)) found.observations.push({ source: 'serviceUnknownField', value });
    }
  } else if (store === 'claude-credentials') {
    for (const value of openCodeClaudeStoreValues(document)) found.observations.push({ source: 'claudeCredential', value });
    const value = record(file?.enterpriseGateway)?.idpRefreshToken;
    if (typeof value === 'string') {
      const spelling = openCodeFormSpelling(value);
      if (spelling) found.observations.push({ source: 'claudeGatewayRefresh', value, spellings: [spelling] });
    }
  } else if (store === 'claude-device-keys') {
    for (const value of openCodeClaudeDeviceKeyValues(document)) found.observations.push({ source: 'claudeDeviceKey', value });
  } else if (store === 'claude-configuration') {
    found.observations.push({ source: 'claudePrimaryApiKey', value: file?.primaryApiKey });
    const maps = [file?.mcpServers, ...Object.values(record(file?.projects) ?? {}).map((project) => record(project)?.mcpServers)];
    for (const server of maps.flatMap((map) => Object.values(record(map) ?? {})).map(record)) {
      found.observations.push(...openCodeJsonHeaders('claudeMcpHeader', server?.headers));
      found.observations.push(...openCodeJsonEntries('claudeMcpEnvironment', server?.env));
      found.helpers += helpers(server, CLAUDE_MCP_HELPERS);
    }
  } else {
    found.observations.push(...openCodeJsonEntries('claudeSettingsEnvironment', file?.env));
    found.environments.push(environment(file?.env));
    found.helpers += helpers(file, OPENCODE_CLAUDE_CREDENTIAL_HELPERS);
  }
}

/**
 * For a server the provider launched, every credential these stores hold, at the 8-character floor, and as each
 * JSON store writes it (with their recorded spellings):
 * - OpenCode's own: its earlier sign-in file (`auth.json` in its data directory, `$XDG_DATA_HOME` else
 *   `~/.local/share`, then `opencode`), its background service's password (`service.json` in `$XDG_STATE_HOME` else
 *   `~/.local/state`, then `opencode`) and the `Basic` token it sends with it, the ticket of the PTY restart handoff it
 *   leaves beside that record (`service.json.pty-handoff`), each OpenTunnel profile's token and
 *   private key (`opentunnel/<profile>/` in the data directory), and, from 2.4.2, in that state directory: each PTY
 *   daemon's token, which every request to its socket carries (`pty/<name>/service.json`), and the seed of the machine
 *   identity every paired machine trusts (`machine/home-key`, 32 raw bytes), as base64url, base64 and hex;
 * - Claude Code's, which the bundled Claude agent SDK copies for the Claude Code it runs: `.credentials.json`,
 *   `.config.json`, `settings.json` and `cowork_settings.json` in `CLAUDE_CONFIG_DIR` else `~/.claude`; `.device-keys.json`
 *   there and in `~/.claude` (2.1.325's own credential-file list); `.claude.json` and each OAuth environment's
 *   (`.claude-staging-oauth.json`, `-local-oauth`, `-custom-oauth`) in `CLAUDE_CONFIG_DIR` else the home; the project's
 *   `.claude/settings.json` and `.claude/settings.local.json`; and the managed settings, each settings `env` read as the
 *   launch environment is; once OpenCode can use its Claude agent provider (`claudeInUse`), each credential helper they
 *   name is untraced;
 * - Effect's cluster client's Kubernetes service account token.
 */
export async function openCodeStoreCredentials(context: OpenCodeProcessContext, claudeInUse = false):
  Promise<OpenCodeAmbientCredentials & Readonly<{ service?: OpenCodeServiceRecord }>> {
  const launch = context.process;
  const { env, cwd } = launch;
  const home = env.HOME;
  const claudeDirectories = openCodeClaudeConfigurationDirectories(context);
  let [untraced, unread] = [claudeDirectories.untraced, 0];
  const texts: string[] = [];
  const read = async (path: string) => {
    const found = await readOpenCodeFileBounded(resolve(cwd, path), OPENCODE_AMBIENT_FILE_BYTES, launch.signal);
    if (found.kind === 'unread') unread += 1;
    return found.kind === 'text' ? found.text : undefined;
  };
  const json = async (path: string, keep?: (text: string) => void) => {
    const text = await read(path);
    if (text === undefined) return undefined;
    texts.push(text);
    keep?.(text);
    const parsed = openCodeJsonParsed(text);
    // A store whose text does not parse holds what the provider cannot read: protection is partial.
    if (parsed === undefined) unread += 1;
    return parsed;
  };
  const data = env.XDG_DATA_HOME || (home && join(home, '.local', 'share'));
  const state = env.XDG_STATE_HOME || (home && join(home, '.local', 'state'));
  const config = openCodeServiceGlobalRoot(env, cwd);
  const claude = env.CLAUDE_CONFIG_DIR || (home && join(home, '.claude'));
  if (!data || !state || !config || !claude) untraced += 1;
  const stores: [string | undefined | '', Store][] = [[data && join(data, 'opencode', 'auth.json'), 'opencode-auth'],
    [config && join(config, 'service.json'), 'opencode-service'],
    ...openCodeClaudeStoreFiles(context, claudeDirectories.directories),
    ...[...['settings.json', 'settings.local.json'].map((name) => join(context.directory || cwd, '.claude', name)), ...CLAUDE_MANAGED_SETTINGS]
      .map((path) => [path, 'claude-settings'] as [string | undefined, Store])];
  const found: Found = { observations: [], helpers: 0, environments: [] };
  for (const [path, store] of stores) {
    if (path) storeCredentials(store, await json(path, store === 'opencode-service' ? (text) => { found.serviceText = text; } : undefined), found);
  }
  const { observations } = found;
  if (claudeInUse) untraced += found.helpers;
  for (const env of found.environments.filter((entries) => Object.keys(entries).length > 0)) {
    const read = await openCodeEnvironmentCredentials({ ...launch, env }, 'settings', texts);
    observations.push(...read.observations);
    [untraced, unread] = [untraced + read.untraced, unread + read.unread];
  }
  const service = record(state ? await json(join(state, 'opencode', 'service.json')) : undefined);
  if (typeof service?.password === 'string' && service.password) {
    observations.push({ source: 'servicePassword', value: service.password },
      { source: 'serviceBasic', value: Buffer.from(`opencode:${service.password}`, 'utf8').toString('base64') });
  }
  // A service already running, which the provider never starts, runs in an environment it cannot know: partial while registered.
  if (service) untraced += 1;
  // The PTY restart handoff the service leaves its replacement beside its record (mode 0600): its ticket.
  observations.push({ source: 'servicePtyTicket',
    value: record(record(state ? await json(join(state, 'opencode', 'service.json.pty-handoff')) : undefined)?.handoff)?.ticket });
  if (data) {
    const tunnels = join(data, 'opentunnel');
    const listed = await listOpenCodeSubdirectoriesBounded(tunnels, launch.signal);
    unread += listed === undefined ? 1 : listed.unanswered;
    const profiles = listed?.names ?? [];
    if (profiles.length > OPENCODE_AMBIENT_CACHE_FILES) untraced += 1;
    for (const profile of profiles.slice(0, OPENCODE_AMBIENT_CACHE_FILES)) {
      for (const file of ['token', 'private-key.pem']) {
        const fileText = await read(join(tunnels, profile, file));
        observations.push({ source: 'tunnelCredential', value: fileText?.trim(), fileText });
      }
    }
  }
  if (state) {
    const ptys = join(state, 'opencode', 'pty');
    const listed = await listOpenCodeSubdirectoriesBounded(resolve(cwd, ptys), launch.signal);
    unread += listed === undefined ? 1 : listed.unanswered;
    const daemons = listed?.names ?? [];
    if (daemons.length > OPENCODE_AMBIENT_CACHE_FILES) untraced += 1;
    for (const daemon of daemons.slice(0, OPENCODE_AMBIENT_CACHE_FILES)) observations.push({ source: 'ptyDaemonToken', value: record(await json(join(ptys, daemon, 'service.json')))?.token });
    const key = await readOpenCodeFileBounded(resolve(cwd, state, 'opencode', 'machine', 'home-key'), OPENCODE_AMBIENT_FILE_BYTES, launch.signal,
      { encoding: 'latin1' });
    if (key.kind === 'unread') unread += 1;
    const seed = key.kind === 'text' ? Buffer.from(key.text, 'latin1') : undefined;
    if (seed?.length === HOME_KEY_BYTES) {
      for (const encoding of ['base64url', 'base64', 'hex'] as const) observations.push({ source: 'machineIdentity', value: seed.toString(encoding) });
    }
  }
  const fileText = await read(CLUSTER_TOKEN);
  observations.push({ source: 'clusterToken', value: fileText?.trim(), fileText });
  return { observations: openCodeWithJsonSpellings(observations, texts), untraced, unread,
    ...(context.kind === 'launch' && found.service ? { service: { env: found.service, text: found.serviceText } } : {}) };
}
