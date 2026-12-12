// ------------------------------------------------------------------------------------------------
//                expansion.ts - Claude Code's own variable expansion, as its 2.1.328 binary does it (checklist 6)
// ------------------------------------------------------------------------------------------------
// Claude Code expands `${VAR}` and `${VAR:-default}` in the configuration it loads, and blanks the names
// on its own lists: for every target its own credentials, session variables, and the telemetry names
// (`OTEL_*`) its environment holds; toward a remote URL or header also third-party credentials, proxies,
// package-index settings and a few patterns. An HTTP hook's headers take `$VAR` or `${VAR}` (upper-case
// names only) for names its `allowedEnvVars` lists, blank the same way, and drop CR, LF and NUL. The
// lists are the binary's, recorded with every site that expands in
// tests/support/releases/2.1.328/expansion-sites.json; tests/expansionCensus.test.ts reads them from the
// installed binary and fails when they change. Blanking that depends on how Claude was launched (its
// subprocess-scrub, hosted and HIPAA modes) or on a value's content (a credential-bearing `*_BASE_URL`)
// is not mirrored: the provider evaluates the value and learns it, failing closed.

import { CLAUDE_CODE_SUBSTITUTION_ORIGINS, claudeCodeCredentialSyntax } from './credentialSources.js';
import { claudeCodeNameKind } from './credentialVariables.js';
import { copyCredentialOrigins, type CredentialOriginSpan } from './credentialProvenance.js';
import { copyCredentialFieldSpelling, credentialFieldSpelling, type CredentialSpelling } from './credentialSpellings.js';
import type { ClaudeCodeSubstitution } from './configurationFiles.js';

export const CLAUDE_CODE_EXPANSION_LISTS = Object.freeze({
  /** Claude Code's own credentials (blanked everywhere). */
  own: Object.freeze(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
    'CLAUDE_CODE_GATEWAY_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR', 'CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR',
    'CCR_AGENT_PROXY_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_ARTIFACTS_API_TOKEN', 'CLAUDE_CODE_SLACK_TAG_TOKEN', 'CLAUDE_CODE_HFI_BEARER_TOKEN',
    'CLAUDE_BRIDGE_OAUTH_TOKEN', 'CLAUDE_TRUSTED_DEVICE_TOKEN', 'AGENT_PROXY_AUTH_TOKEN', 'CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN',
    'CLAUDE_BG_AUTH_SNAPSHOT_PATH', 'CLAUDE_BG_SOCKET_TOKENS_PATH', 'CLAUDE_BG_RV_AUTH', 'CLAUDE_BG_PTY_AUTH', 'CLAUDE_BG_CLAIM_AUTH']),
  /** Its credential files and service secrets, each also as `INPUT_<name>` (blanked everywhere). */
  files: Object.freeze(['CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_SESSION_INGRESS_TOKEN_FILE', 'CLAUDE_CODE_HOST_CREDS_FILE',
    'CLAUDE_CODE_MESSAGING_TOKEN', 'MCP_CLIENT_SECRET', 'MCP_XAA_IDP_CLIENT_SECRET', 'ENVIRONMENT_SERVICE_KEY',
    'SELF_HOSTED_RUNNER_POOL_SECRET', 'SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET']),
  /** The memory service's names, telemetry-like (blanked when Claude's environment holds them). */
  memory: Object.freeze(['CLAUDE_CODE_MEMORY_API_BASE_URL', 'CLAUDE_CODE_MEMORY_API_TOKEN']),
  /** Session and launch variables (blanked everywhere); 2.1.332 adds its host and relaunch flags, blanked here for every release. */
  session: Object.freeze(['CLAUDE_CODE_SUBSCRIPTION_TYPE', 'CLAUDE_CODE_RATE_LIMIT_TIER', 'CLAUDE_CODE_PLUGIN_ATTRIBUTION',
    'CLAUDE_CODE_SKILL_ATTRIBUTION', 'CLAUDE_CODE_BRIDGE_CHILD_AUTO_DEFAULT', 'CLAUDE_CODE_BRIDGE_CHILD_ARTIFACT',
    'CLAUDE_CODE_BRIDGE_CHILD_MACHINE_SETTINGS', 'CLAUDE_CODE_BRIDGE_CHILD_PROJECTS_ENTRYPOINT', 'CLAUDE_CODE_BRIDGE_CHILD_CLI_ENTRYPOINT',
    'CLAUDE_CODE_BRIDGE_CHILD_START_DIR', 'CLAUDE_CODE_CONFIG_PROBE', 'CLAUDE_CODE_HOST_PROMPT_SUPERSEDES_RECORD', 'CLAUDE_CODE_MCP_SERVE_SETTINGS',
    'CLAUDE_CODE_MCP_SERVE_ENABLED_PLUGINS', 'CLAUDE_CODE_MCP_SERVE_MACHINE_PLUGINS', 'CLAUDE_CODE_REMOTE_TOOLS_FORWARD',
    'CLAUDE_CODE_REMOTE_TOOLS_DESKTOP_APP_HOST', 'CLAUDE_CODE_MCP_SERVE_WORKSPACE_ROOT', 'CLAUDE_CODE_SESSION_KIND', 'CLAUDE_BG_SOURCE',
    'CLAUDE_BG_DISPATCH_ENTRYPOINT', 'CLAUDE_BG_ISOLATION', 'CLAUDE_BG_BACKEND', 'CLAUDE_CODE_SESSION_NAME', 'CLAUDE_CODE_RESUME_INTERRUPTED_TURN',
    'CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS', 'CLAUDE_CODE_RESUME_PROMPT', 'CLAUDE_CODE_RESUME_SHOWS_CUT_OFF_CALLS',
    'CLAUDE_CODE_RESUME_REASON', 'CLAUDE_CODE_RESUME_SOURCE_ALIVE', 'CLAUDE_CODE_SESSION_BEGAN_AS_COPY', 'CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME',
    'CLAUDE_BG_POST_CLEAR_RESPAWN', 'CLAUDE_BG_SESSION_PERMISSION_RULES', 'CLAUDE_BG_MEMORY_TOGGLED_OFF', 'CLAUDE_BG_AUTO_MEMORY_OFF',
    'CLAUDE_BG_GATEWAY_ROUTED', 'CLAUDE_BG_WORKSPACE_TRUSTED', 'CLAUDE_BG_CARRIED_PROMPTS_SHA256', 'CLAUDE_BG_GATEWAY_WITHHELD',
    'CLAUDE_BG_SESSION_CREDENTIAL', 'CLAUDE_CODE_RELAUNCH_HOME_TRUST', 'CLAUDE_CODE_RELAUNCH_SANDBOX_HOLD', 'CLAUDE_CODE_RELAUNCH_RESUME_HINT_FLAGS',
    'CLAUDE_CODE_RESUME_HINT_COMMAND', 'CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS', 'CLAUDE_CODE_CHILD_NOTES_DIR',
    'CLAUDE_BG_DISPATCHER_SUBSCRIPTION_TYPE', 'CLAUDE_BG_DISPATCHER_RATE_LIMIT_TIER',
    'CLAUDE_CODE_HOST_STARTED_AHEAD', 'CLAUDE_BG_CRASH_UPLOAD_JUDGED', 'CLAUDE_CODE_RELAUNCH_BYPASS_SWITCH', 'CLAUDE_CODE_RELAUNCH_SEAT_LAUNCH']),
  /** Credentials it withholds from remote URLs and headers, each also as `INPUT_<name>`, except `remoteExempt`. */
  remoteCredentials: Object.freeze(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN',
    'CLAUDE_CODE_RUNNER_MODEL_SOCKET', 'CLAUDE_CODE_ARTIFACTS_API_TOKEN', 'CLAUDE_CODE_MEMORY_API_TOKEN', 'CLAUDE_CODE_SLACK_TAG_TOKEN',
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS',
    'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_GHA_CREDS_PATH',
    'AZURE_CLIENT_SECRET', 'IDENTITY_HEADER', 'MSI_SECRET', 'AZURE_CLIENT_CERTIFICATE_PATH', 'AZURE_CLIENT_CERTIFICATE_PASSWORD',
    'AZURE_PASSWORD', 'AZURE_FEDERATED_TOKEN_FILE', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
    'CLOUDSDK_AUTH_ACCESS_TOKEN', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN',
    'HUGGINGFACEHUB_API_TOKEN', 'NODE_AUTH_TOKEN', 'NUGET_AUTH_TOKEN', 'CARGO_REGISTRY_TOKEN', 'TWINE_PASSWORD', 'TWINE_USERNAME', 'PYPI_TOKEN',
    'PYPI_API_TOKEN', 'UV_PUBLISH_TOKEN', 'UV_PUBLISH_PASSWORD', 'UV_PUBLISH_USERNAME', 'FLIT_PASSWORD', 'FLIT_USERNAME', 'HATCH_INDEX_AUTH',
    'HATCH_INDEX_USER', 'GEM_HOST_API_KEY', 'MATURIN_PYPI_TOKEN', 'MATURIN_PASSWORD', 'MATURIN_USERNAME', 'CONAN_LOGIN_USERNAME', 'CONAN_PASSWORD',
    'ANACONDA_API_TOKEN', 'BINSTAR_API_TOKEN', 'VAULT_TOKEN', 'VAULT_AUTH_TOKEN', 'VAULT_ROLE_ID', 'VAULT_SECRET_ID', 'CONSUL_HTTP_TOKEN',
    'CONSUL_HTTP_AUTH', 'NOMAD_TOKEN', 'NOMAD_HTTP_AUTH', 'CI_REGISTRY_USER', 'CI_DEPLOY_USER', 'JF_USER', 'FASTLANE_SESSION',
    'MATCH_GIT_BASIC_AUTHORIZATION', 'SONAR_TOKEN', 'SONARQUBE_SCANNER_PARAMS', 'SONAR_SCANNER_JSON_PARAMS', 'SLACK_WEBHOOK_URL', 'SLACK_WEBHOOK',
    'DISCORD_WEBHOOK', 'DISCORD_WEBHOOK_URL', 'TEAMS_WEBHOOK_URL', 'MS_TEAMS_WEBHOOK_URI', 'ANTHROPIC_IDENTITY_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN_FILE',
    'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE', 'CLOUDSDK_AUTH_AUTHORIZATION_TOKEN_FILE', 'AZURE_AUTH_LOCATION', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_RUNTIME_URL', 'ALL_INPUTS', 'VSS_NUGET_EXTERNAL_FEED_ENDPOINTS',
    'ARTIFACTS_CREDENTIALPROVIDER_EXTERNAL_FEED_ENDPOINTS', 'VSS_NUGET_ACCESSTOKEN', 'ARTIFACTS_CREDENTIALPROVIDER_ACCESSTOKEN', 'COMPOSER_AUTH',
    'OVERRIDE_GITHUB_TOKEN', 'DEFAULT_WORKFLOW_TOKEN', 'SSH_SIGNING_KEY']),
  remoteExempt: Object.freeze(['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN', 'HUGGINGFACEHUB_API_TOKEN']),
  /** Further names withheld from remote URLs and headers, each also as `INPUT_<name>`. */
  remoteExtra: Object.freeze(['AWS_CONTAINER_AUTHORIZATION_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN', 'CLOUDSDK_AUTH_ACCESS_TOKEN',
    'GOOGLE_OAUTH_ACCESS_TOKEN', 'AZURE_CLIENT_CERTIFICATE_PASSWORD', 'AZURE_PASSWORD', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE', 'CLAUDE_CODE_CLIENT_KEY',
    'CLAUDE_CODE_CLIENT_CERT', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'CARGO_REGISTRY_TOKEN', 'NPM_TOKEN',
    'CODEARTIFACT_AUTH_TOKEN', 'PIP_INDEX_URL', 'PIP_EXTRA_INDEX_URL', 'UV_INDEX_URL', 'UV_EXTRA_INDEX_URL', 'UV_DEFAULT_INDEX', 'UV_INDEX',
    'GOPROXY', 'GOAUTH', 'PYPI_TOKEN', 'TWINE_PASSWORD']),
  /** Package-manager prefixes whose credential and user names are withheld from remote targets. */
  prefixes: Object.freeze(['INPUT_', 'ORG_GRADLE_PROJECT_', 'POETRY_PYPI_TOKEN_', 'POETRY_HTTP_BASIC_', 'CARGO_REGISTRIES_',
    'CONAN_LOGIN_USERNAME_', 'CONAN_PASSWORD_']),
  userPrefixes: Object.freeze(['POETRY_HTTP_BASIC_', 'CONAN_LOGIN_USERNAME_']),
  /** Bundler settings that are not credentials (`BUNDLE_<setting>__…`). */
  bundleSettings: Object.freeze(['BUILD', 'LOCAL', 'MIRROR', 'PATH', 'WITH', 'WITHOUT', 'CACHE', 'DISABLE', 'IGNORE', 'ONLY']),
});

const L = CLAUDE_CODE_EXPANSION_LISTS;
const withInput = (names: readonly string[]) => names.flatMap((name) => [name, `INPUT_${name}`]);
const upper = (names: readonly string[]) => new Set(names.map((name) => name.toUpperCase()));
const EVERYWHERE = upper([...L.own, ...withInput(L.files), ...L.session]);
const EXEMPT = new Set<string>(L.remoteExempt);
const REMOTE = upper([...withInput(L.remoteCredentials).filter((name) => !EXEMPT.has(name.replace(/^INPUT_/u, ''))), ...withInput(L.remoteExtra)]);
/** The names a hook header never takes, whatever its `allowedEnvVars` say. */
const HOOK_OWN = upper([...withInput(L.own), ...withInput(L.files)]);
const PREFIX = new RegExp(`^(?:${L.prefixes.join('|')})`, 'iu');
const USER_PREFIX = new RegExp(`^(?:INPUT_)?(?:${L.userPrefixes.join('|')})`, 'iu');
const BUNDLE = new RegExp(`^(?:INPUT_)?BUNDLE_(?!(?:${L.bundleSettings.join('|')})__(?!(?:[A-Za-z0-9]+(?:___[A-Za-z0-9]+)*__)+[A-Za-z]{2,}$))\\w*__`, 'iu');

/** Telemetry and service names Claude treats as its own (`LSt`). */
function telemetry(name: string): boolean {
  const bare = name.startsWith('INPUT_') ? name.slice(6) : name;
  return bare.startsWith('CLAUDE_CODE_ARTIFACT') && bare.endsWith('_BASE_URL') || L.memory.includes(bare)
    || bare.startsWith('OTEL_') || bare === 'CLAUDE_CODE_OTEL_DIAG_STDERR';
}

/** The patterns withheld from remote targets (`Qnt`); a package-manager credential name is judged by the provider's credential rule. */
function remotePattern(name: string): boolean {
  const bare = name.replace(/^INPUT_/u, '');
  const dashed = bare.replace(/-/gu, '_');
  const packageCredential = PREFIX.test(dashed) && (USER_PREFIX.test(dashed) || /USER(?:_?NAME)?_?[0-9]*$/iu.test(dashed)
    || ['credential', 'documented'].includes(claudeCodeNameKind(dashed)));
  return telemetry(name) || /^GIT_CONFIG_(?:PARAMETERS|(?:KEY|VALUE)_\d+)$/u.test(bare) || /^CARGO_REGISTRIES_[A-Z0-9_]+_TOKEN$/u.test(bare)
    || packageCredential || BUNDLE.test(bare);
}

const configuredNames = Symbol('configured environment names');
const settledNames = Symbol('settled environment names');
/** Before every layer is read: the names whose values are final, and who hears of a value that waits for the rest. */
type Settled = Readonly<{ names: ReadonlySet<string>; onWaiting: () => void }>;
type Environment = Readonly<Record<string, string | undefined>> & { readonly [configuredNames]?: ReadonlySet<string>; readonly [settledNames]?: Settled };

/** An expansion consulted a name whose value a layer not yet read may still set. */
export class ClaudeCodeUnsettled extends Error {}

/**
 * The environment before Claude's layers are all read: only the names a layer added to it (`claudeCodeConfiguredEnvironment`) are
 * final; an expansion that consults any other name, where its value matters, throws `ClaudeCodeUnsettled` instead of guessing.
 */
export const claudeCodeUnsettledEnvironment = (onWaiting: () => void): Readonly<Record<string, string>> & Environment =>
  ({ [settledNames]: { names: new Set<string>(), onWaiting } });

/** `decide()`, or `undecided` when it consulted a name `env` has not settled (whose waiting it reports). */
export function claudeCodeDecided<Result>(env: Environment, decide: () => Result, undecided: Result): Result {
  try {
    return decide();
  } catch (error) {
    if (!(error instanceof ClaudeCodeUnsettled)) throw error;
    env[settledNames]?.onWaiting();
    return undecided;
  }
}

/** Claude's configuration layers override the launch environment, keeping each winning value's origin. */
export function claudeCodeConfiguredEnvironment(base: Readonly<Record<string, string>> & Environment, layer: Readonly<Record<string, string>>): Readonly<Record<string, string>> & Environment {
  const settled = base[settledNames];
  const merged = { ...base, ...layer, [configuredNames]: new Set([...(base[configuredNames] ?? []), ...Object.keys(layer)]),
    ...settled ? { [settledNames]: { ...settled, names: new Set([...settled.names, ...Object.keys(layer)]) } } : {} };
  for (const name of Object.keys(merged)) copyCredentialFieldSpelling(Object.hasOwn(layer, name) ? layer : base, merged, name);
  return merged;
}

export function claudeCodePluginEnvironment(env: Environment, path: string): Environment {
  const settled = env[settledNames];
  const scoped = { ...env, CLAUDE_PLUGIN_ROOT: path, ...settled ? { [settledNames]: { ...settled, names: new Set([...settled.names, 'CLAUDE_PLUGIN_ROOT']) } } : {} };
  for (const key of Object.keys(env)) if (key !== 'CLAUDE_PLUGIN_ROOT') copyCredentialFieldSpelling(env, scoped, key);
  return scoped;
}

/** Whether Claude Code writes `""` for `name` (with `value` in its environment `env`), toward a remote URL or header when `remote`. */
export function claudeCodeBlanked(name: string, value: string | undefined, env: Environment, remote: boolean): boolean {
  const key = name.toUpperCase();
  const listed = EVERYWHERE.has(key) || telemetry(key) && Object.keys(env).some((entry) => entry.toUpperCase() === key)
    || remote && (REMOTE.has(key) || remotePattern(key));
  return listed && (value !== undefined || remote);
}

const literalOrigins = (text: string, written?: CredentialSpelling): CredentialOriginSpan[] => [
  { kind: 'literal', start: 0, end: text.length, source: text, from: 0, written },
];

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/gu;

type Substitution = ClaudeCodeSubstitution & { readonly launch?: true };
export type ClaudeCodeExpansion = Readonly<{ text: string; syntax: string; substituted: readonly Substitution[]; origins: readonly CredentialOriginSpan[]; blanked: readonly string[] }>;

/**
 * One native interpolation pass. The parallel syntax string marks only dollar signs inserted by a launch value as literal.
 * It is used exclusively to recognize configuration references; the actual bytes always come from text.
 */
function interpolate(text: string, pattern: RegExp, env: Environment, resolve: (match: RegExpMatchArray) =>
  { name: string; value: string | undefined; fallback?: string; missing?: string; blanked: boolean; fixed?: boolean }, sourceSyntax: string,
  sourceOrigins: readonly CredentialOriginSpan[], hook = false): ClaudeCodeExpansion {
  const substituted: Substitution[] = [];
  const blanked: string[] = [];
  const origins: CredentialOriginSpan[] = [];
  const clean = (part: string) => hook ? part.replace(UNSENT, '') : part;
  let expanded = '';
  let syntax = '';
  let from = 0;
  function copy(start: number, end: number, at: number) {
    if (!hook) {
      origins.push(...copyCredentialOrigins(sourceOrigins, start, end, at));
      return;
    }
    // Hook headers drop CR, LF and NUL; carry each retained run with its original coordinates.
    for (const part of text.slice(start, end).matchAll(/[^\r\n\0]+/gu)) {
      const left = start + part.index;
      origins.push(...copyCredentialOrigins(sourceOrigins, left, left + part[0].length, at));
      at += part[0].length;
    }
  }
  for (const match of text.matchAll(pattern)) {
    const literal = clean(text.slice(from, match.index));
    const entry = resolve(match);
    // `fixed`: blanked whatever the name's value, so no layer still unread can change what is inserted.
    if (env[settledNames] && !env[settledNames].names.has(entry.name) && !entry.fixed) throw new ClaudeCodeUnsettled(entry.name);
    const launch = !entry.blanked && entry.value !== undefined && !env[configuredNames]?.has(entry.name);
    const inserted = clean(entry.blanked ? '' : entry.value ?? entry.fallback ?? entry.missing ?? match[0]);
    const at = expanded.length + literal.length;
    copy(from, match.index, expanded.length);
    if (entry.blanked) blanked.push(entry.name);
    else if (entry.value !== undefined) {
      substituted.push({ name: entry.name, value: inserted, at, ...(launch ? { launch: true } : {}) });
      const source = entry.value;
      for (const part of hook ? source.matchAll(/[^\r\n\0]+/gu) : source.matchAll(/[\s\S]+/gu)) {
        const start = origins.at(-1)?.end ?? at;
        const position = Math.max(start, at);
        origins.push({ kind: 'variable', start: position, end: position + part[0].length, source, from: part.index, written: credentialFieldSpelling(env, entry.name), ...(launch ? { raw: true } : {}) });
      }
    } else if (entry.fallback !== undefined) {
      substituted.push({ name: entry.name, value: inserted, defaulted: true, at });
      const start = match.index + match[0].indexOf(':-') + 2;
      origins.push(...copyCredentialOrigins(sourceOrigins, start, start + entry.fallback.length, at).map((span) => ({ ...span, kind: 'default' as const })));
    } else if (entry.missing === undefined) copy(match.index, match.index + match[0].length, at);
    expanded += literal + inserted;
    const unchanged = !entry.blanked && entry.value === undefined && entry.fallback === undefined && entry.missing === undefined;
    const origin = launch ? CLAUDE_CODE_SUBSTITUTION_ORIGINS.launch
      : entry.fallback !== undefined ? CLAUDE_CODE_SUBSTITUTION_ORIGINS.default : CLAUDE_CODE_SUBSTITUTION_ORIGINS.settings;
    const insertedSyntax = unchanged ? sourceSyntax.slice(match.index, match.index + match[0].length) : claudeCodeCredentialSyntax(origin, inserted);
    syntax += clean(sourceSyntax.slice(from, match.index)) + insertedSyntax;
    from = match.index + match[0].length;
  }
  const tail = clean(text.slice(from));
  copy(from, text.length, expanded.length);
  return { text: expanded + tail, syntax: syntax + clean(sourceSyntax.slice(from)), substituted, blanked, origins };
}

/** Claude's one pass over an MCP configuration value, with its remote-target blanking rules. */
export function claudeCodeExpand(text: string, env: Environment, { remoteSink = false, syntax = text, origins, written }: {
  readonly remoteSink?: boolean;
  readonly syntax?: string;
  readonly origins?: readonly CredentialOriginSpan[];
  readonly written?: CredentialSpelling;
} = {}): ClaudeCodeExpansion {
  return interpolate(text, REFERENCE, env, ([, variable, fallback]) => {
    const name = variable!;
    const value = env[name];
    return { name, value, ...(fallback !== undefined ? { fallback } : {}), blanked: claudeCodeBlanked(name, value, env, remoteSink),
      fixed: remoteSink && claudeCodeBlanked(name, undefined, {}, true) };
  }, syntax, origins ?? literalOrigins(text, written));
}

/** A value Claude Code uses as written, with no reference expanded (managed policy's servers, `expandVars: !1`). */
export function claudeCodeAsWritten(text: string, { syntax = text, origins, written }: {
  readonly syntax?: string;
  readonly origins?: readonly CredentialOriginSpan[];
  readonly written?: CredentialSpelling;
} = {}): ClaudeCodeExpansion {
  return interpolate(text, /(?!)/gu, {}, () => ({ name: '', value: undefined, blanked: false }), syntax, origins ?? literalOrigins(text, written));
}

const HOOK_REFERENCE = /\$\{([A-Z_][A-Z0-9_]*)\}|\$([A-Z_][A-Z0-9_]*)/gu;
const UNSENT = /[\r\n\0]/gu;

/**
 * An HTTP hook header as Claude Code fills it (`n1s`): a name outside `allowed` (the hook's `allowedEnvVars`, narrowed by policy) gives
 * `""`, as does one of Claude's own credentials and, unless policy lists it (`exempt`), any name it withholds from a remote target.
 */
export function claudeCodeHookHeader(text: string, allowed: ReadonlySet<string>, exempt: ReadonlySet<string>, env: Environment, written?: CredentialSpelling): ClaudeCodeExpansion {
  return interpolate(text, HOOK_REFERENCE, env, ([, braced, bare]) => {
    const name = (braced ?? bare)!;
    const value = env[name];
    // Toward a remote target, blanking never depends on the value.
    const blanked = !allowed.has(name) || HOOK_OWN.has(name.toUpperCase()) || !exempt.has(name) && claudeCodeBlanked(name, value, env, true);
    return { name, value, missing: '', blanked, fixed: blanked };
  }, text, literalOrigins(text, written), true);
}
