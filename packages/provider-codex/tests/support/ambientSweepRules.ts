// ------------------------------------------------------------------------------------------------
//                ambientSweepRules.ts - How each name and path the Codex binary holds is classified, with its evidence - Dependencies: binarySweep
// ------------------------------------------------------------------------------------------------

import { sweepPaths, sweepVariableNames } from './binarySweep.js';

export type SweepClass = 'credential store' | 'credential variable' | 'ordinary' | 'not applicable';
/**
 * How a credential entry is protected: `codex variable` at any length, `library variable` at D59's floor, `proxy
 * userinfo` and `otlp headers` by their parsers, `site:<id>` by that census site, `config/read` by the configuration
 * sites and `plugin reader` by the plugin sites.
 */
export interface SweepEntry {
  readonly class: SweepClass;
  readonly evidence: string;
  readonly learnedBy?: string;
  /** A name the binary holds only run into a neighbour. */
  readonly recovered?: true;
  /** For a fragment, the binary text around it. */
  readonly context?: string;
}
/** Entries sharing a class, evidence and protection, as recorded: each item, and a fragment's binary text. */
export interface SweepGroup extends Omit<SweepEntry, 'context'> {
  readonly items: readonly string[];
  readonly context?: Readonly<Record<string, string>>;
}
type Rule = readonly [RegExp, SweepClass, string, string?];

const CODEX = 'codex variable';
const LIBRARY = 'library variable';
const CLI = 'a command-line value name or state of a subcommand the provider never runs (binary help text)';

export const VARIABLE_RULES: readonly Rule[] = [
  [/^(?:OPENAI_API_KEY|CODEX_API_KEY|CODEX_ACCESS_TOKEN|AWS_BEARER_TOKEN_BEDROCK|CODEX_CONNECTORS_TOKEN|CODEX_GUARDIAN_DECISIONS_API_KEY|AZURE_CLIENT_SECRET|CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN|NODE_REPL_AUTH_TOKEN)$/u,
    'credential variable', 'Codex reads it as a credential: its auth manager, Bedrock route, connectors, Guardian, Azure client, exec-server and Node REPL name it (binary string)', CODEX],
  [/^(?:AWS_SECRET_ACCESS_KEY|SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_SECURITY_TOKEN|AWS_CONTAINER_AUTHORIZATION_TOKEN)$/u,
    'credential variable', 'aws-config 1.8.12 reads it for the environment or container route (binary string beside AWS_ACCESS_KEY_ID)', LIBRARY],
  [/^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/u, 'credential variable', 'the network proxy\'s credential broker lists it beside API-key prefixes (binary string)', LIBRARY],
  [/^(?:(?:HTTP|HTTPS|ALL|WS|WSS|FTP|YARN_HTTP|YARN_HTTPS|NPM_CONFIG_HTTP|NPM_CONFIG_HTTPS|NPM_CONFIG|BUNDLE_HTTP|BUNDLE_HTTPS|PIP|DOCKER_HTTP|DOCKER_HTTPS)_PROXY|(?:http|https|all|ws|wss|ftp)_proxy|npm_config_(?:http_|https_)?proxy)$/u,
    'credential variable', 'a proxy URL Codex\'s HTTP clients or its network proxy read; a password in its userinfo is a credential (binary string)', 'proxy userinfo'],
  [/^OTEL_EXPORTER_OTLP_(?:(?:TRACES|METRICS|LOGS)_)?HEADERS$/u, 'credential variable', 'opentelemetry-otlp 0.31.0 sends its name=value pairs as exporter headers (binary string)', 'otlp headers'],
  [/^CODEX_GITHUB_PERSONAL_ACCESS_TOKEN$/u, 'credential variable', 'named only in help text suggesting it as an MCP server\'s bearer_token_env_var, where that site learns it', 'site:mcp_servers.*.bearer_token_env_var'],
  [/^(?:AWS_CONFIG_FILE|AWS_SHARED_CREDENTIALS_FILE)$/u, 'credential store', 'aws-config moves its profile files with it (binary string beside ~/.aws/config)', 'site:model_providers.*.aws (static profile keys)'],
  [/^(?:AWS_WEB_IDENTITY_TOKEN_FILE|AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE)$/u, 'credential store', 'aws-config reads the token file it names (binary string)', 'site:AWS token files'],
  [/^AWS_LOGIN_CACHE_DIRECTORY$/u, 'credential store', 'aws-config keeps login-session tokens in the directory it names (binary string beside accessToken, secretAccessKey, sessionToken)', 'site:AWS login cache'],
  [/^OPENAI_IDENTITY_TOKEN_FILE$/u, 'credential store', 'Codex reads the workload identity subject token from the file it names (binary string)', 'site:OPENAI_IDENTITY_TOKEN_FILE'],
  [/^SPIFFE_ENDPOINT_SOCKET$/u, 'credential store', 'names the SPIFFE Workload API socket Codex asks for a JWT-SVID, which it exchanges for an access token, when OPENAI_IDENTITY_TOKEN_SOURCE is spiffe (0.172.0, source line codex/login/src/auth/workload_identity.rs:174)', 'site:SPIFFE_ENDPOINT_SOCKET (workload identity)'],
  [/^OPENAI_IDENTITY_TOKEN_SOURCE$/u, 'ordinary', 'selects where the workload identity subject token comes from, file or spiffe; each route is its own census site (0.172.0, source line codex/login/src/auth/workload_identity.rs:152)'],
  [/^GOOGLE_APPLICATION_CREDENTIALS$/u, 'credential store', 'Codex checks the Google Cloud credential file it names and passes it to gcloud (binary string)', 'site:GOOGLE_APPLICATION_CREDENTIALS'],
  [/^AZURE_FEDERATED_TOKEN_FILE$/u, 'credential store', 'Codex lists it among credential variable names; the file it names holds a federated token (binary string)', 'site:AZURE_FEDERATED_TOKEN_FILE'],
  [/^CODEX_HOME$/u, 'credential store', 'the home of auth.json, .credentials.json and secrets/ (binary strings)', 'site:auth.json (file store)'],
  [/^HOME$/u, 'credential store', 'the home of ~/.aws, ~/.config/gcloud and the default CODEX_HOME (binary strings)', 'site:model_providers.*.aws (static profile keys)'],
  [/^CODEX_AUTH$/u, 'credential store', 'the secret name of Codex\'s login in its keyring-backed secret store ("CODEX_AUTH should be a valid secret name", binary string)', 'site:cli_auth_credentials_store (keyring)'],
  [/^MCP_OAUTH$/u, 'credential store', 'the secret name of MCP OAuth tokens in Codex\'s keyring-backed secret store (binary string beside .credentials.json)', 'site:mcp_oauth_credentials_store (keyring)'],
  [/^(?:USERPROFILE|APPDATA|LOCALAPPDATA)$/u, 'not applicable', 'a Windows home or profile directory; the package supports macOS and Linux only'],
  [/^AWS_ACCESS_KEY_ID$/u, 'ordinary', 'an access key id: an identifier, not a secret'],
  [/^(?:AWS_CA_BUNDLE|SSL_CERT_FILE|SSL_CERT_DIR|CODEX_CA_CERTIFICATE|CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|NODE_EXTRA_CA_CERTS|GIT_SSL_CAINFO|CARGO_HTTP_CAINFO|NPM_CONFIG_CAFILE|npm_config_cafile|PIP_CERT|BUNDLE_SSL_CA_CERT|CLOUDSDK_CORE_CUSTOM_CA_CERTS_FILE|DENO_CERT)$/u, 'ordinary', 'a CA certificate bundle: public certificates'],
  [/(?:^|_)NO_?PROXY$|^no_proxy$|^npm_config_noproxy$|^ELECTRON_GET_USE_PROXY$|^NODE_USE_ENV_PROXY$|^SQLITE_FORCE_PROXY_LOCKING$/u, 'ordinary', 'a proxy exception list or switch'],
  [/^AWS_(?:AUTH_SCHEME_PREFERENCE|EC2_METADATA_SERVICE_ENDPOINT|EC2_METADATA_SERVICE_ENDPOINT_MODE|IGNORE_CONFIGURED_ENDPOINT_URLS?|CONTAINER_CREDENTIALS_RELATIVE_URI|CONTAINER_CREDENTIALS_FULL_URI|PROFILE|REGION|DEFAULT_REGION|ROLE_ARN|ROLE_SESSION_NAME|ACCOUNT_ID|EC2_METADATA_DISABLED)$/u, 'ordinary', 'aws-config configuration or an endpoint URL'],
  [/_URLS?$|_URI$|_ENDPOINT$|_HOST$|^CODEX_URL$|_URL_OVERRIDE$/u, 'ordinary', 'a URL or host: configuration'],
  [/^TERM_PROGRAM|VTE_VERSION|GHOSTTY_|WEZTERM_|ALACRITTY_|KITTY_/u, 'ordinary', 'terminal detection'],
  [/^GST_PLUGIN_(?:SYSTEM_)?PATH(?:_1_0)?$/u, 'ordinary', 'GStreamer\'s plugin directories for the realtime voice runtime (source line)'],
  [/^(?:X509|OSSL|PKCS\d*|OCSP|EVP|CTLOG|NETSCAPE|EC_PRIVATEKEY|SSL_SESSION|BARE_(?:PUBKEY|ALGOR))(?:_|$)|^(?:AUTHORITY_(?:INFO_ACCESS|KEYID)|NAMING_AUTHORITY|EXTENDED_KEY_USAGE|PKEY_USAGE_PERIOD|PROXY_CERT_INFO_EXTENSION|SSL_DIR|OPENSSL_NO_STORE)$/u,
    'not applicable', 'an OpenSSL ASN.1 type, function or error name: the Linux build links OpenSSL statically'],
  [/^(?:(?:CLIENT|SERVER)_(?:EARLY_|HANDSHAKE_)?TRAFFIC_SECRET(?:_[0N])?|(?:EARLY_)?EXPORTER_SECRET|STATELESS_RESET_TOKEN|INVALID_TOKEN|KEY_SENTVAL)$/u, 'not applicable', 'a TLS 1.3 key-log label or QUIC protocol constant'],
  [/^(?:DBUS_[A-Z0-9_]+|DESKTOP_SESSION|KDE_FULL_SESSION|KDE_SESSION_VERSIO?N?)$/u, 'ordinary', 'a desktop session variable or D-Bus authentication mechanism: zbus reaches the Secret Service keyring over D-Bus, and the browser opener picks a browser (source line)'],
  [/^(?:XAUTHORITY|PIPEWIRE_RUNTIME_DIR|TREE_MAGIC_DIR)$/u, 'not applicable', 'read by the TUI\'s clipboard, audio and file-type libraries (x11rb, cpal, tree_magic_mini; source lines), which the app-server the provider runs never uses'],
  [/^CODEX_APP_SERVER_(?:DISABLE_MANAGED_CONFIG|MANAGED_CONFIG_PATH|TEST_USER_CONFIG_FILE)$|^CODEX_DAEMON_SHUTDOWN_(?:FILE|SOCKET)$/u, 'ordinary', 'an app-server or daemon switch, or the location of a configuration layer config/read reports (source lines)'],
  [/^[A-Z0-9_]{8}[HI]\d?$|^H_DIR$|^CODEX_CA_CERTIFIE_EXTRA_CA_CERTS$|^R_CA$|^AWS_ACCESS_KEY_ISUPPORTED_GROUPS6$|^AWS_DEFAULT_PROFPRIVATE$|^ECRET_ACCESS_KEYAWS4$|^E_EXTRA_CA_CERTSLE$|^CREDENTIALS_FILEAWS_SHARED_CREDEE$|^npm_config_cafil$|^DOCKER_HTTP_PROXNFIG_HTTPS_PROXY$|^NPM_CONFIG_HTTPSONFIG_HTTP_PROXY$|^NPM_CONFIG_HTTP_BUNDLE_HTTPS_PROXY$/u, 'not applicable', 'pieces of names the x86-64 compiler moves as 8-byte immediates, run into the instruction bytes around them'],
  [/^MCP_(?:TEST|EXPECT)_|^CODEX_TEST_|^MCP_STREAMABLE_HTTP_/u, 'not applicable', 'a variable of a test server or harness built from the workspace, which Codex does not run'],
  [/^(?:TYPE_COMPILED_METHODS|USER_CREDENTIALS|AUTHCODE_EXPIRED?)/u, 'not applicable', 'an interpreter constant or an OAuth error code'],
  [/^SSLKEYLOGFILE$/u, 'ordinary', 'a file rustls and rama write TLS session keys to when it is set (source line); Codex reads no credential from it'],
  [/^(?:END_HEADERS|N?FINAL_SIZE_ERROR|MCP_SERVER_CONFIG|ALL_IDPWDOLDPW|CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_IDPWDOLDPW|DIRINCLUDE_MANAGED_CONFIG|CONFIG_PROFILE_V2SANDBOX_MODE|PORTPROXY_PRIVATE_IPS_VIA_UPSTREAM|ALL_ATTRIBUTION_PROXY)/u, 'not applicable', 'a run of protocol, enum or variable names the binary keeps back to back'],
  [/^(?:credential|mismatchnetwork|network|outbound|upstream)_proxy$/u, 'not applicable', 'a configuration key or module name, not a variable'],
  [/^GIT_|^GIX_|^SSH_ASKPASS$/u, 'ordinary', 'git configuration for local repositories: the binary has no git transport (no gix-transport or gix-credentials), and Codex reports a remote without its userinfo (installed-Codex probe)'],
  [/^(?:CODEX_SESSION_ID|SESSION_ID|TERM_SESSION_ID|WT_SESSION|ZELLIJ_SESSION_NAME|ITERM_SESSION_ID|CODEX_THREAD_ID|CODEX_TOOL_CALL_ID)$/u, 'ordinary', 'a session or terminal identifier'],
  [/^(?:CODEX_TUI_[A-Z_]+|CODEX_SQLITE_HOME|XDG_CONFIG_HOME|XDG_[A-Z_]+|TMPDIR|PWD|TERMINFO_DIRS|CODEX_PERMISSION_PROFILE)$/u, 'ordinary', 'a directory, switch or name of no credential store'],
  [/^CODEX_NETWORK_PROXY_|^CODEX_PROXY_GIT_SSH_COMMAND$|^CODEX_TOOL_CALL_ATTRIBUTION_PROXY$/u, 'not applicable', 'Codex sets it in its own shells; the provider never supplies it'],
  [/^(?:ADD_DIR|AUTH_TOKEN_STDIN|AUTH_TOKEN_UPDATES_STDIN|BEARER_TOKEN_ENV_VAR|CONNECT_HEADERS_STDIN|EXECUTOR_CREDENTIAL_STDIN|REMOTE_AUTH_TOKEN_ENV|OAUTH_RESOURCE|PERMISSIONS_PROFILE|CONFIG_PROFILE(?:_V2)?|IGNORE_USER_CONFIG|INCLUDE_MANAGED_CONFIG|LAST_MESSAGE_FILE|OUT_DIR|PRINT_STARTUP_CONFIG|PROBE_FILESYSTEM_PATH|PROXY_ORIGINS_FILE|PROXY_PRIVATE_IPS_VIA_UPSTREAM|USE_AGENT_IDENTITY_AUTH|UPSTREAM_URL|SOCKET_PATH|STRICT_CONFIG|BYPASS_HOOK_TRUST|CHATGPT_TOKEN_STDIN|REGISTRATION_BEARER_STDIN|TCP_UPSTREAM_PROXY|DANGEROUSLY_BYPASS_APPROVALS_AND_SANDBOX|ACTIONS_ID_TOKEN_REQUEST_URL|USE_URI|AUTH_UPDATED|WS_AUTH|WS_TOKEN_FILE|WS_TOKEN_SHA256|OAUTH_CLIENT_SECRET|OAUTH_CLIENT_ID|OAUTH_CLIENT_REGISTRATION|CLIENT_ID|CLIENT_SECRET|ENV_VAR|SCOPE|DUMP_DIR|WITH_ACCESS_TOKEN|WITH_API_KEY)$/u, 'not applicable', CLI],
  [/^(?:KEY_DOMINANCE_THRESHOLD|ALLOWED_INTERFACE_KEYS|DEFAULT_URL|DEFAULT_BASE_URL|DEFAULT_MANUAL_URL|DEFAULT_OUTPUT_PATH|DEFAULT_PATH|LATEST_MODEL_URL|LATEST_MODEL_BASE_URL|SCRIPT_DIR|SCRIPT_PATH|STAGING_DIR|COMMIT_MSG_FILE|TRACE_BUNDLE|CODE_MODE_HOST|REDACTED_SECRET)$/u,
    'not applicable', 'a constant or variable of a script or prompt Codex bundles, which runs in the agent\'s shell if at all'],
  [/^(?:EC_KEY|EVP_PKEY|RSA_PKEY_CTX|PRIVATE_SCALAR_OPS1?|O\d(?:PUBLIC_KEY_OPS|PRIVATE_KEY_OPS|EC_PUBLIC_KEY_P|PRIVATE_SCALAR_OPS)|KEY_UPDATE_ERROR|INLINE_CAP?|NEW_TOKEN|HASH_HEADER|HEADER_SIZE?|MAX_HEADER_SIZE|REQUEST_HEADER_FIELDS_TOO_LARGE|S9TOKEN_MAP1|NO_VIABLE_PATH)$/u, 'not applicable', 'a TLS, QUIC, HTTP or crypto library constant'],
  [/^(?:TEAM_API_KEY|DEFAULT_MAX_INPUT_TOKENS)$/u, 'not applicable', 'an example name in help text, or a constant an error message names'],
  [/^(?:DEFAULT_FOREIGN_KEYS|TEMP_STORE|ICC_PROFILE|INTERNET_CACHE|CARGO_MANIFEST_DIR)$/u, 'not applicable', 'a SQLite, image, Windows or build constant'],
];
const CREDENTIAL_NAME = /KEY|TOKEN|SECRET|PASS|PWD|CRED|AUTH|COOKIE|SESSION|SIGNATURE|JWT|BEARER|DSN|CERT|PRIVATE|HEADER/u;
const LOCATION_NAME = /_(?:FILE|PATH|DIR|DIRS|URI|URL|HOME|PROXY|ENDPOINT|HOST|CONFIG|CACHE|PROFILE|CA|CAINFO|BUNDLE|STORE|DIRECTORY|CAFILE)$|^(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMPDIR)$|_proxy$|^npm_config|_PROXY|CONFIG_/u;
/** Names the binary holds only run into a neighbour, recovered so each is classified on its own. */
export const RECOVERED_NAMES = ['AWS_CONTAINER_AUTHORIZATION_TOKEN', 'GOOGLE_APPLICATION_CREDENTIALS', 'OPENAI_IDENTITY_TOKEN_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'OAUTH_CLIENT_REGISTRATION', 'OAUTH_CLIENT_SECRET', 'CLIENT_SECRET', 'AUTH_TOKEN_STDIN', 'CODEX_SESSION_ID', 'AWS_AUTH_SCHEME_PREFERENCE',
  'CODEX_REFRESH_TOKEN_URL_OVERRIDE'];

const GIT = 'git state of a local repository: the binary has no git transport, and Codex reports `git remote get-url origin` without its userinfo (installed-Codex probe: a `user:password@` remote arrives as `https://example.invalid/repo.git`)';
const ENCRYPTED = 'Codex\'s keyring-backed secrets in CODEX_HOME/secrets, encrypted with a key it keeps in the keyring ("failed to persist secrets key in keyring", binary string)';
export const PATH_RULES: readonly Rule[] = [
  [/gateway_oauth\.json/u, 'credential store', 'Codex keeps model-provider gateway OAuth tokens in CODEX_HOME/secrets/gateway_oauth.json (binary string; installed-Codex probe: an unparsable file there stops its authorization request)', 'site:secrets/gateway_oauth.json'],
  [/\.age$/u, 'credential store', ENCRYPTED, 'site:secrets/*.age (encrypted)'],
  [/^\.env$/u, 'credential store', 'Codex loads CODEX_HOME/.env into its own environment as it starts, refusing CODEX_* names (source line codex-rs/arg0/src/lib.rs:276; strace trace)', 'site:CODEX_HOME/.env'],
  [/(?:^|[^a-z])environments\.toml$/u, 'credential store', 'the exec-server environments Codex reads as it starts: auth_bearer_token, env and url (source line codex-rs/exec-server/src/environment_toml.rs:41; strace trace)', 'site:environments.toml'],
  [/(?:^|[^.])auth\.json/u, 'credential store', 'Codex\'s login, AuthDotJson, under the file store (binary string)', 'site:auth.json (file store)'],
  [/\.credentials\.json/u, 'credential store', 'rmcp-client\'s MCP OAuth file store, FallbackTokenEntry (binary string)', 'site:.credentials.json (MCP OAuth file store)'],
  [/\.aws\/(?:config|credentials)$/u, 'credential store', 'aws-config\'s profile files (binary string)', 'site:model_providers.*.aws (static profile keys)'],
  [/org\/freedesktop\/secrets|org\.freedesktop\.Secret/u, 'credential store', 'the Secret Service, Linux\'s keyring, which Codex reaches over D-Bus', 'site:cli_auth_credentials_store (keyring)'],
  [/\.aws\/sso(?:\/cache)?/u, 'credential store', 'aws-config\'s SSO token cache: accessToken, refreshToken, clientSecret (binary string)', 'site:AWS SSO token cache'],
  [/\.aws\/login\/cache/u, 'credential store', 'aws-config\'s login-session cache: accessToken.secretAccessKey and sessionToken, refreshToken, idToken, dpopKey (binary string)', 'site:AWS login cache'],
  [/(?:managed_config|requirements|config)\.toml/u, 'credential store', 'Codex\'s configuration layers, whose credential settings config/read reports to the configuration census', 'config/read'],
  [/plugin\.json|(?:^|[./])mcp\.json|app\.json/u, 'credential store', 'a plugin\'s manifest or MCP definitions, read by the plugin reader under the plugin site rules', 'plugin reader'],
  [/\.claude\.json/u, 'ordinary', 'Claude Code\'s configuration, which Codex reads only for a migration the member asks for; imported servers become config/read settings'],
  [/\.pem$/u, 'ordinary', 'a CA trust bundle: public certificates'],
  [/^\.git(?:config|attributes|ignore|modules|lint)?(?:\/|$)|^\.configgit\/|^\.gitignoreinfo/u, 'ordinary', GIT],
  [/^\.env|\.envrc|htpasswd|htaccess|htgroups/u, 'not applicable', 'a file type in the bundled syntax-highlighting definitions'],
  [/^event\.key$/u, 'not applicable', 'a JavaScript property in a bundled web page'],
  [/^\/(?:\.well-known\/(?:token|client_secret)|accounts\/switch-workspace-token|deviceauth\/token|oauth\/token)$/u, 'not applicable', 'an HTTP endpoint path of an OAuth or device-code login, not a file'],
  [/\.aws\/credentials(?:agent|encountered|set)$/u, 'credential store', 'aws-config\'s profile files, the literal run into the one after it (binary string)', 'site:model_providers.*.aws (static profile keys)'],
  [/^\.(?:password|credential)$|^\.turn_attribution|^\/referenced_image\//u, 'not applicable', 'a URL field, configuration key or run of names the binary keeps back to back, not a file'],
  [/^\/latest\/meta-data\/iam\/security-credentials$/u, 'credential store', 'the EC2 instance metadata path aws-config fetches run-time credentials from, not a file (binary string)', 'site:model_providers.*.aws (run-time credentials)'],
  [/^\/private\/etc\/(?:master\.)?passwd$/u, 'not applicable', 'a file the macOS sandbox policy names; Codex reads no credential from it'],
  [/^\/etc\/passwd$/u, 'not applicable', 'the user database musl\'s libc reads for the home directory, which holds no password'],
  [/^\.(?:bash|zsh|zlog|zprofile|zshenv|zshrc|profile|bashrc|bash_profile|login)/u, 'not applicable', 'a shell startup file the user\'s shell evaluates for Codex\'s shell snapshot; Codex reads no credential from it'],
];
const STORE_SHAPED = /\.aws|gcloud|netrc|npmrc|pypirc|\.ssh|id_rsa|\.docker|kube|keychain|keyring|gateway|\.credentials|secrets\/|\.age$/iu;
const DOT_DIRECTORY = /(?:^|\/)\.[a-z][A-Za-z0-9_-]*\/|\.age$/u;
const CREDENTIAL_TERM = /credential|secret|token|passw|netrc|npmrc|pypirc|id_rsa|id_ed25519|\.key$|\.age$/iu;
/** A file whose own name holds a credential term is store-shaped wherever it lies: one name, with at most one extension. */
function credentialFile(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const file = name.length <= 64 && /^\.?[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]{1,8})?$/u.test(name) && (path.includes('/') || name.startsWith('.') || name.includes('.'));
  return file && CREDENTIAL_TERM.test(name);
}

const GCLOUD = 'Google\'s documentation for the gcloud Codex runs as `gcloud auth application-default print-access-token` (binary string); gcloud is not installed here to probe';
/** What the `gcloud` Codex runs reads beyond the binary: Application Default Credentials and its own configuration. */
export const DELEGATED: Readonly<Record<string, SweepEntry>> = {
  CLOUDSDK_CONFIG: { class: 'credential store', evidence: `moves gcloud's configuration directory (${GCLOUD})`, learnedBy: 'site:gcloud application default credentials' },
  '~/.config/gcloud/application_default_credentials.json': { class: 'credential store', evidence: `the Application Default Credentials file (${GCLOUD})`, learnedBy: 'site:gcloud application default credentials' },
  'credential_source.file': { class: 'credential store', evidence: `an external account's subject token file (${GCLOUD})`, learnedBy: 'site:Google Cloud credential file (Vertex)' },
  'credential_source.headers': { class: 'credential store', evidence: `headers an external account sends for its subject token (${GCLOUD})`, learnedBy: 'site:Google external account headers' },
  'credential_source.executable.output_file': { class: 'credential store', evidence: `an executable source's cached subject token (${GCLOUD})`, learnedBy: 'site:Google executable output file' },
  'cert_configs.workload.key_path': { class: 'credential store', evidence: `the mTLS private key a certificate config names: credential_source.certificate's certificate_config_location, else GOOGLE_API_CERTIFICATE_CONFIG, else certificate_config.json in the gcloud directory (${GCLOUD})`, learnedBy: 'site:Google certificate key' },
  GOOGLE_API_CERTIFICATE_CONFIG: { class: 'credential store', evidence: `names the certificate config whose workload.key_path is a private key (${GCLOUD})`, learnedBy: 'site:Google certificate key' },
  '~/.config/gcloud/configurations/config_*': { class: 'credential store', evidence: `gcloud's named configurations: [proxy] password, [auth] credential_file_override and access_token_file (${GCLOUD})`, learnedBy: 'site:gcloud configurations' },
  CLOUDSDK_PROXY_PASSWORD: { class: 'credential variable', evidence: `gcloud's proxy password (${GCLOUD})`, learnedBy: LIBRARY },
  CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: { class: 'credential store', evidence: `a credential file gcloud uses instead (${GCLOUD})`, learnedBy: 'site:gcloud configurations' },
  CLOUDSDK_AUTH_ACCESS_TOKEN_FILE: { class: 'credential store', evidence: `an access token file gcloud reads (${GCLOUD})`, learnedBy: 'site:gcloud configurations' },
  'gcloud access token': { class: 'credential variable', evidence: 'the token gcloud mints and prints for Codex', learnedBy: 'site:model_providers.* (gcloud)' },
  '~/.config/gcloud/credentials.db and legacy_credentials': { class: 'not applicable', evidence: `gcloud's own login for \`gcloud auth login\`, which the application-default command does not use (${GCLOUD})` },
};

/** `entries` grouped as recorded, in item order. */
export function groupCodexSweep(entries: Readonly<Record<string, SweepEntry>>): SweepGroup[] {
  const groups = new Map<string, { entry: Omit<SweepEntry, 'context'>; items: string[]; context: Record<string, string> }>();
  for (const [item, { context, ...entry }] of Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const key = JSON.stringify([entry.class, entry.evidence, entry.learnedBy, entry.recovered]);
    const group = groups.get(key) ?? groups.set(key, { entry, items: [], context: {} }).get(key)!;
    group.items.push(item);
    if (context !== undefined) group.context[item] = context;
  }
  return [...groups.values()].map(({ entry, items, context }) => ({ ...entry, items, ...(Object.keys(context).length ? { context } : {}) }));
}

/** Recorded groups as one entry per item. */
export function expandCodexSweep(groups: readonly SweepGroup[]): Record<string, SweepEntry> {
  return Object.fromEntries(groups.flatMap(({ items, context, ...entry }) => items.map((item) => [item, { ...entry, ...(context?.[item] ? { context: context[item] } : {}) }])));
}

export interface ClassifiedSweep {
  readonly variables: Readonly<Record<string, SweepEntry>>;
  readonly paths: Readonly<Record<string, SweepEntry>>;
  /** Credential-shaped names and paths no rule classified, with the binary text around each. */
  readonly unclassified: readonly string[];
}

/**
 * Every name and path `binary` holds, classified; a credential-shaped one no rule covers is listed as unclassified. A
 * fragment may belong to a name the sources read, as the x86-64 build keeps some names only in pieces.
 */
export function classifyCodexSweep(binary: string, sourceNames: readonly string[] = []): ClassifiedSweep {
  const unclassified: string[] = [];
  const context = (item: string) => {
    const at = binary.indexOf(item);
    return at < 0 ? '' : binary.slice(Math.max(0, at - 40), at + item.length + 40).replace(/[^\x20-\x7e]/gu, '.');
  };
  const ruled = (item: string, rules: readonly Rule[]) => rules.find(([pattern]) => pattern.test(item));
  /** `known` holds only names a rule classifies. */
  const classify = (item: string, rules: readonly Rule[], known: readonly string[], shaped: (value: string) => boolean, fallback: SweepEntry): SweepEntry => {
    const rule = ruled(item, rules);
    if (rule) return { class: rule[1], evidence: rule[2], ...(rule[3] ? { learnedBy: rule[3] } : {}) };
    // A string run into its neighbour, or one cut short, belongs to the classified literal its binary text holds; a
    // name that extends one at an underscore is a name of its own.
    const runInto = (other: string) => {
      const at = item.indexOf(other);
      return at >= 0 && !item.slice(0, at).endsWith('_') && !item.slice(at + other.length).startsWith('_');
    };
    const candidates = known.filter((other) => other !== item
      && (runInto(other) || (other.startsWith(item) && other.length - item.length <= 3) || (item.length > 5 && other.includes(item.slice(0, -1)))));
    if (candidates.length > 0) {
      const around = context(item);
      const whole = candidates.sort((a, b) => Number(around.includes(b)) - Number(around.includes(a)) || b.length - a.length)[0]!;
      return { class: 'not applicable', evidence: `a fragment of the literal \`${whole}\` run into its neighbours in the binary`, context: around.trim() };
    }
    if (shaped(item)) unclassified.push(`${item} :: ${context(item)}`);
    return fallback;
  };
  const extracted = sweepVariableNames(binary);
  const recovered = RECOVERED_NAMES.filter((name) => !extracted.includes(name) && binary.includes(name));
  const names = [...extracted, ...recovered];
  const nameShaped = (value: string) => CREDENTIAL_NAME.test(value) || LOCATION_NAME.test(value);
  const ordinaryName: SweepEntry = { class: 'ordinary', evidence: 'rule: no credential term, location or URL in the name; whether Codex reads it as a variable or holds it as another constant, it names no credential' };
  const known = [...new Set([...names, ...sourceNames])].filter((name) => name.length >= 4 && ruled(name, VARIABLE_RULES));
  const variables = Object.fromEntries(names.sort().map((name) => [name, {
    ...classify(name, VARIABLE_RULES, known, nameShaped, ordinaryName), ...(recovered.includes(name) ? { recovered: true as const } : {}),
  }]));
  const pathShaped = (value: string) => (STORE_SHAPED.test(value) && DOT_DIRECTORY.test(value) || credentialFile(value))
    && !/\.com\/|\.org\/|\.io-|\/v1$/u.test(value);
  const notRead: SweepEntry = { class: 'not applicable', evidence: 'rule: no credential store: a source location, symbol, URL path, media type, configuration key or message text, or a file holding no credential (logs, sessions, history, state)' };
  const paths = Object.fromEntries(sweepPaths(binary).map((path) => [path, classify(path, PATH_RULES, [], pathShaped, notRead)]));
  return { variables, paths, unclassified };
}

/**
 * The names a release's sources read (`sources`, each with its first source line), classified by the same
 * rules first, whether or not the binary holds the literal whole (the x86-64 build keeps some only in pieces); one
 * no rule covers, whose literal the binary lacks, is code not compiled into it unless its name looks like a credential.
 */
export function classifyCodexSourceNames(binary: string, sources: Readonly<Record<string, string>>): Pick<ClassifiedSweep, 'variables' | 'unclassified'> {
  const unclassified: string[] = [];
  const variables = Object.fromEntries(Object.entries(sources).map(([name, at]): [string, SweepEntry] => {
    const rule = VARIABLE_RULES.find(([pattern]) => pattern.test(name));
    if (rule) return [name, { class: rule[1], evidence: rule[2], ...(rule[3] ? { learnedBy: rule[3] } : {}) }];
    // An x86-64 immediate holds a name's first 8 bytes, so a name with neither in the binary is in no code it runs.
    if (!binary.includes(name) && !binary.includes(name.slice(0, 8))) {
      return [name, { class: 'not applicable', evidence: 'read at a source line whose literal, and whose first 8 bytes, the binary lacks, so that code is not compiled in (a test helper, another platform or an unused feature)' }];
    }
    if (CREDENTIAL_NAME.test(name) || LOCATION_NAME.test(name)) unclassified.push(`${name} :: ${at}`);
    return [name, { class: 'ordinary', evidence: 'rule: no credential term, location or URL in the name' }];
  }));
  return { variables, unclassified };
}
