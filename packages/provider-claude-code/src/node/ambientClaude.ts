// ------------------------------------------------------------------------------------------------
//                ambientClaude.ts - Claude Code's own credential files and the Anthropic profile store (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude Code reads credentials from files of its own (tests/support/releases/<version>/ambient-stores.json
// pins each reader). The Anthropic profile store, which the bundled Anthropic SDK and Claude's own
// profile code find at ANTHROPIC_CONFIG_DIR, else `$XDG_CONFIG_HOME/anthropic`, else
// `~/.config/anthropic`: every profile's `configs/<profile>.json` names its credentials file (by
// default `credentials/<profile>.json`, which holds an OAuth access and refresh token) and, for an
// OIDC federation, its identity token file; ANTHROPIC_IDENTITY_TOKEN_FILE names one too. The files a
// cloud session keeps under `/home/claude/.claude/remote`, the session ingress token file, the
// background session's auth snapshot and socket tokens, and the self-hosted runner's environment keys
// Claude's runner setup saves in the home folder. Every one is learned, whichever profile or source
// Claude would select (D59), with the proof each session token makes for the runner's model socket. A
// token a federation exchange mints, and one Claude takes from an inherited file descriptor, are untraced.

import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

import { ambientEntries, ambientHome, ambientJson, ambientJsonSecrets, ambientPath, ambientSecrets, type ClaudeCodeAmbientReader } from './ambientReader.js';
import type { ClaudeCodeLearnedValue, CredentialOpaqueSource } from './credentialVariables.js';

/** Where a cloud session keeps its token files: an absolute host path, outside any session's home. */
export const CLAUDE_CODE_REMOTE_DIRECTORY = '/home/claude/.claude/remote';
const REMOTE_FILES = ['.oauth_token', '.api_key', '.session_ingress_token'];
/** The variables naming a descriptor Claude reads a credential from (the provider's spawn passes none beyond stdio). */
const DESCRIPTORS = ['CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR',
  'CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR', 'CCR_AGENT_PROXY_TOKEN_FILE_DESCRIPTOR'];

/** The profile store's directory, as the SDK finds it. */
function profileStore(env: ClaudeCodeAmbientReader['env']): string | undefined {
  const named = env.ANTHROPIC_CONFIG_DIR?.trim();
  if (named) return named;
  if (process.platform === 'win32') return env.APPDATA?.trim() ? join(env.APPDATA.trim(), 'Anthropic') : undefined;
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(xdg, 'anthropic');
  return env.HOME?.trim() ? join(env.HOME.trim(), '.config', 'anthropic') : undefined;
}

/** A file's trimmed text, as Claude reads a token file. */
const text = async (reader: ClaudeCodeAmbientReader, path: string | undefined) => (path ? (await reader.read(path))?.trim() : undefined);
const token = async (source: CredentialOpaqueSource, reader: ClaudeCodeAmbientReader, path: string | undefined) =>
  ambientSecrets(source, await text(reader, path));

/**
 * The runner's environment keys: `~/claude-runner-<the key's last six>.key`, which Claude's runner setup saves at mode 0600, and
 * `~/claude-runner-setup.key`, the file its setup prompt hands the runner when the operator saves the key by hand.
 */
const RUNNER_KEY = /^claude-runner-[^/\\]+\.key$/u;

/** The header value Claude sends the self-hosted runner's model socket for a session token (`x-claude-runner-model-proof`). */
const runnerProof = (session: string) => `ccr-model-v1-${createHash('sha256').update(`ccr-model-v1:${session}`).digest('hex')}`;

/** Every profile's credentials and identity token, and whether some profile or the environment configures a federation. */
async function profiles(reader: ClaudeCodeAmbientReader, store: string): Promise<{ learned: ClaudeCodeLearnedValue[]; federated: boolean; refreshing: boolean }> {
  const configs = (await reader.list(join(store, 'configs'))).filter((name) => name.endsWith('.json'));
  const credentials = new Set((await reader.list(join(store, 'credentials'))).filter((name) => name.endsWith('.json')).map((name) => join(store, 'credentials', name)));
  const identities: string[] = [];
  let federated = false;
  let refreshing = false;
  for (const name of configs) {
    const authentication = (await ambientJson(reader, join(store, 'configs', name)))?.authentication as Record<string, unknown> | undefined;
    if (authentication?.type === 'oidc_federation') federated = true;
    if (authentication?.type === 'user_oauth') refreshing = true;
    const path = authentication?.credentials_path;
    // A relative credentials path is tried against the store and against the working directory, as Claude does.
    if (typeof path === 'string' && path.trim()) for (const candidate of isAbsolute(path) ? [path] : [join(store, path), ambientPath(reader, path)]) credentials.add(candidate);
    const identity = (authentication?.identity_token as Record<string, unknown> | undefined)?.path;
    if (typeof identity === 'string') identities.push(ambientPath(reader, identity));
  }
  const learned: ClaudeCodeLearnedValue[] = [];
  for (const path of credentials) {
    const file = await ambientJson(reader, path);
    learned.push(...ambientJsonSecrets('anthropic.access_token', file, 'access_token'), ...ambientJsonSecrets('anthropic.refresh_token', file, 'refresh_token'));
  }
  for (const path of identities) learned.push(...await token('anthropic.identityTokenFile', reader, path));
  return { learned, federated, refreshing };
}

/** Every credential Claude Code's own files hold, on any route; `firstParty` (the route that uses a profile) reports a federation's minted token. */
export async function claudeCodeOwnCredentials(reader: ClaudeCodeAmbientReader, firstParty: boolean): Promise<readonly ClaudeCodeLearnedValue[]> {
  const { env } = reader;
  const store = profileStore(env);
  const none: Awaited<ReturnType<typeof profiles>> = { learned: [], federated: false, refreshing: false };
  const { learned, federated, refreshing } = store ? await profiles(reader, ambientPath(reader, store)) : none;
  // A federation's minted token is cached (CLAUDE_CODE_FEDERATION_CACHE_DIR, else the store's credentials/federation), and a later
  // session sends a cached one without exchanging: every entry of both directories is learned.
  const caches = [env.CLAUDE_CODE_FEDERATION_CACHE_DIR?.trim() && ambientPath(reader, env.CLAUDE_CODE_FEDERATION_CACHE_DIR.trim()),
    store && join(ambientPath(reader, store), 'credentials', 'federation')].filter((path): path is string => !!path);
  for (const entry of await ambientEntries(reader, [...new Set(caches)])) learned.push(...ambientJsonSecrets('anthropic.access_token', entry, 'access_token'), ...ambientJsonSecrets('anthropic.refresh_token', entry, 'refresh_token'));
  const identity = env.ANTHROPIC_IDENTITY_TOKEN_FILE?.trim();
  learned.push(...await token('anthropic.identityTokenFile', reader, identity && ambientPath(reader, identity)));
  const descriptor = DESCRIPTORS.some((name) => env[name]?.trim());
  // Claude opens these in any session (a cloud session writes them; tests/ambientTrace.test.ts sees the reads).
  const remote = await Promise.all(REMOTE_FILES.map((name) => text(reader, join(CLAUDE_CODE_REMOTE_DIRECTORY, name))));
  const ingress = await text(reader, env.CLAUDE_SESSION_INGRESS_TOKEN_FILE && ambientPath(reader, env.CLAUDE_SESSION_INGRESS_TOKEN_FILE));
  learned.push(...ambientSecrets('claude.remoteTokenFile', ...remote), ...ambientSecrets('claude.ingressTokenFile', ingress));
  const sessions = [env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, remote[REMOTE_FILES.indexOf('.session_ingress_token')], ingress];
  learned.push(...ambientSecrets('claude.runnerProof', ...sessions.flatMap((session) => (session ? [runnerProof(session)] : []))));
  const home = ambientHome(env, reader.accountHome);
  if (home) for (const name of (await reader.list(home)).filter((entry) => RUNNER_KEY.test(entry))) learned.push(...await token('claude.runnerKeyFile', reader, join(home, name)));
  const snapshot = env.CLAUDE_BG_AUTH_SNAPSHOT_PATH && await ambientJson(reader, ambientPath(reader, env.CLAUDE_BG_AUTH_SNAPSHOT_PATH));
  if (snapshot) learned.push(...ambientJsonSecrets('claude.snapshot.accessToken', snapshot, 'accessToken'), ...ambientJsonSecrets('claude.snapshot.gatewayToken', snapshot, 'gatewayToken'));
  const sockets = env.CLAUDE_BG_SOCKET_TOKENS_PATH && await ambientJson(reader, ambientPath(reader, env.CLAUDE_BG_SOCKET_TOKENS_PATH));
  if (sockets) learned.push(...ambientJsonSecrets('claude.socket.claimAuth', sockets, 'claimAuth'),
    ...ambientJsonSecrets('claude.socket.ptyAuth', sockets, 'ptyAuth'), ...ambientJsonSecrets('claude.socket.rvAuth', sockets, 'rvAuth'));
  if (firstParty && (federated || (env.ANTHROPIC_FEDERATION_RULE_ID?.trim() && env.ANTHROPIC_ORGANIZATION_ID?.trim()))) reader.onUntraced('anthropic:federation');
  if (descriptor) reader.onUntraced('claude:file_descriptor');
  // Claude refreshes a user_oauth profile's token mid-session; the store is read again before each turn, so a turn may see one unread.
  if (firstParty && refreshing) reader.onUntraced('anthropic:profile_refresh');
  return learned;
}
