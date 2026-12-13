// Item 6's learning sources. Written encodings are ordered from the decoded field out to its file.
export type CodexCredentialEncoding = 'json' | 'toml' | 'dotenv' | 'percent' | 'form';
type Origin = 'actual' | 'configured' | 'declared' | 'public';
type Grammar = 'scalar' | 'variable' | 'literal-header' | 'filled-header' | 'redacted-header' | 'managed-header' | 'redacted-scalar' | 'scheme-scalar';

interface Source {
  readonly origin: Origin;
  readonly grammar: Grammar;
  readonly httpHeader: boolean;
  readonly minimum: 1 | 8;
  readonly written: readonly CodexCredentialEncoding[];
  readonly sites: readonly string[];
  readonly ambientCensus?: readonly string[];
}

const actual = { origin: 'actual', grammar: 'scalar', httpHeader: false, minimum: 8, written: [] } as const;
const configured = { ...actual, origin: 'configured' } as const;
const json = { ...actual, written: ['json'] } as const;
const toml = { ...configured, written: ['toml'] } as const;
const variable = { ...actual, grammar: 'variable', minimum: 1 } as const;
const dotenv = { ...actual, written: ['dotenv'] } as const;
const filled = { ...dotenv, grammar: 'filled-header' } as const;
const filledHeader = { ...filled, httpHeader: true } as const;
const literal = { ...toml, grammar: 'literal-header' } as const;
const marked = { ...toml, grammar: 'redacted-header' } as const;

export const CODEX_CREDENTIAL_SOURCES = {
  application: { ...actual, origin: 'declared', minimum: 1, sites: ['credentials.apiKey', 'extraSecretValues'] },
  decryptedKey: { ...actual, minimum: 1, sites: ['decrypted PEM block'] },
  nativeVariable: { ambientCensus: ['features.remote_plugin (CODEX_ACCESS_TOKEN)'], ...variable, written: ['dotenv'], sites: [
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
    'CODEX_CONNECTORS_TOKEN', 'CODEX_GUARDIAN_DECISIONS_API_KEY', 'AZURE_CLIENT_SECRET',
    'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN', 'NODE_REPL_AUTH_TOKEN',
  ] },
  libraryVariable: { ambientCensus: ['AWS environment route', 'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'GitHub token variables'], ...dotenv, sites: [
    'AWS_SECRET_ACCESS_KEY', 'SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN',
    'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'CLOUDSDK_PROXY_PASSWORD',
  ] },
  designatedVariable: { ...variable, written: ['dotenv'], sites: [
    'model_providers.*.env_key', 'mcp_servers.*.bearer_token_env_var', 'plugins.codex.*.bearer_token_env_var',
    'features.network_proxy.credentials.*.env', 'profiles.*.features.network_proxy.credentials.*.env',
    'features.multi_agent_v2.message_board_remote.bearer_token_env_var',
    'profiles.*.features.multi_agent_v2.message_board_remote.bearer_token_env_var',
    'permissions.*.network.mitm.actions.*.inject_request_headers.*.secret_env_var',
    'permissions.*.network.mitm.actions.*.aws_sigv4.secret_access_key.env_var',
    'permissions.*.network.mitm.actions.*.aws_sigv4.session_token.env_var',
    'permissions.*.network.mitm.actions.*.body_secret_substitution.replacements.*.secret.env_var',
  ] },
  dotenvAssignment: { ambientCensus: ['CODEX_HOME/.env', 'CODEX_HOME/.env (configured variable)'], ...dotenv, sites: ['CODEX_HOME/.env assignment'] },
  dotenvConstituent: { ...dotenv, minimum: 1, sites: ['CODEX_HOME/.env substitution'] },
  dotenvPercentConstituent: { ...actual, written: ['percent', 'dotenv'], sites: ['CODEX_HOME/.env substitution into an encoded header or password'] },
  proxyPassword: { ambientCensus: ['proxy URL passwords'], ...actual, written: ['percent', 'dotenv'], sites: [
    ...['HTTP', 'HTTPS', 'ALL', 'WS', 'WSS', 'FTP', 'YARN_HTTP', 'YARN_HTTPS', 'NPM_CONFIG_HTTP', 'NPM_CONFIG_HTTPS',
      'NPM_CONFIG', 'BUNDLE_HTTP', 'BUNDLE_HTTPS', 'PIP', 'DOCKER_HTTP', 'DOCKER_HTTPS'].map((prefix) => `${prefix}_PROXY`),
    'http_proxy', 'https_proxy', 'all_proxy', 'ws_proxy', 'wss_proxy', 'ftp_proxy', 'npm_config_http_proxy', 'npm_config_https_proxy', 'npm_config_proxy',
  ] },
  proxyBasic: { ...actual, sites: ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'] },
  oauthBasic: { ...actual, minimum: 1, sites: ['MCP and enterprise OAuth configured client pairs'] },
  publicUrlPart: { ...actual, origin: 'public', sites: [
    'proxy.url.username', 'proxy.url.query', 'environments.*.url.username', 'environments.*.url.query', 'model_providers.*.model_catalog_url.username',
  ] },
  otlpList: { ambientCensus: ['OTEL_EXPORTER_OTLP_HEADERS'], ...configured, grammar: 'filled-header', httpHeader: true, written: ['percent', 'dotenv'], sites: [
    'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  ] },
  mcpEnvironmentHeader: { ...filledHeader, sites: ['mcp_servers.*.env_http_headers', 'plugins.codex.*.env_http_headers'] },
  modelEnvironmentHeader: { ...filledHeader, sites: ['model_providers.*.env_http_headers'] },
  forwardedVariable: { ...filled, sites: ['mcp_servers.*.env_vars', 'plugins.codex.*.env_vars', 'plugins.agent.*.env_vars'] },
  modelBearer: { ...toml, minimum: 1, sites: ['model_providers.*.experimental_bearer_token'] },
  messageBoardBearer: { ...toml, minimum: 1, sites: [
    'features.multi_agent_v2.message_board_remote.bearer_token', 'profiles.*.features.multi_agent_v2.message_board_remote.bearer_token',
  ] },
  mcpClientSecret: { ...toml, minimum: 1, sites: ['mcp_servers.*.oauth.client_secret'] },
  enterpriseClientSecret: { ...toml, minimum: 1, sites: ['mcp_enterprise_managed_auth.idp.client_secret'] },
  mcpLiteral: { ...literal, httpHeader: true, sites: ['mcp_servers.*.http_headers'] },
  processEnvironment: { ...literal, sites: ['mcp_servers.*.env', 'shell_environment_policy.set'] },
  redactedMap: { ...marked, httpHeader: true, sites: [
    'model_providers.*.http_headers',
    'otel.exporter.*.headers', 'otel.trace_exporter.*.headers', 'otel.metrics_exporter.*.headers',
  ] },
  managedHeader: { ...marked, grammar: 'managed-header', httpHeader: true, sites: [
    'requirements.browserUse.extension.requestHeaders[].value',
    'requirements.network_proxy.header_injections[].headers', 'requirements.experimental_network.header_injections[].headers',
    'requirements.permissions.network.header_injections[].headers',
  ] },
  modelQueryParameter: { ...marked, sites: ['model_providers.*.query_params'] },
  redactedArgument: { ...toml, grammar: 'redacted-scalar', sites: [
    'model_providers.*.auth.args', 'model_providers.*.aws.credential_export.args',
    'model_providers.*.aws.auth_refresh.args', 'model_providers.*.gateway_oauth.credential_export.args',
  ] },
  catalogUrl: { ...toml, grammar: 'redacted-scalar', sites: ['model_providers.*.model_catalog_url'] },
  oauthUrl: { ...toml, origin: 'public', sites: ['model_providers.*.gateway_oauth endpoint URLs', 'requirements.config_server.oauth endpoint URLs'] },
  catalogPassword: { ...configured, written: ['percent', 'toml'], sites: ['model_providers.*.model_catalog_url.password', 'OAuth endpoint and resource URL passwords'] },
  catalogQuery: { ...configured, grammar: 'scheme-scalar', written: ['form', 'toml'], sites: ['model_providers.*.model_catalog_url.query', 'OAuth endpoint and resource URL query values'] },
  pluginClientSecret: { ...configured, minimum: 1, written: ['json'], sites: ['plugins.codex.*.oauth.client_secret'] },
  pluginLiteral: { ...configured, grammar: 'literal-header', httpHeader: true, written: ['json'], sites: ['plugins.codex.*.http_headers', 'plugins.agent.*.headers'] },
  pluginEnvironment: { ...configured, grammar: 'literal-header', written: ['json'], sites: ['plugins.codex.*.env', 'plugins.agent.*.env'] },
  environmentsBearer: { ambientCensus: ['environments.toml'], ...toml, minimum: 1, sites: ['environments.*.auth_bearer_token'] },
  environmentsMap: { ...literal, sites: ['environments.*.env'] },
  environmentsUrl: { ...toml, origin: 'public', sites: ['environments.*.url'] },
  environmentsPassword: { ...configured, written: ['percent', 'toml'], sites: ['environments.*.url.password'] },
  authStore: { ambientCensus: ['auth.json (file store)'], ...json, sites: [
    'auth.json.OPENAI_API_KEY', 'auth.json.tokens.id_token', 'auth.json.tokens.access_token', 'auth.json.tokens.refresh_token',
    'auth.json.agent_identity', 'auth.json.agent_identity.agent_private_key', 'auth.json.personal_access_token',
    'auth.json.bedrock_api_key.api_key', 'auth.json.bedrock_access_keys.secret_access_key', 'auth.json.bedrock_access_keys.session_token',
  ] },
  identityClaims: { ambientCensus: ['auth.json (agent identity JWT)'], ...json, sites: ['AgentIdentityJwtClaims.agent_private_key'] },
  oauthStore: { ambientCensus: ['.credentials.json (MCP OAuth file store)'], ...json, sites: ['.credentials.json.*.access_token', '.credentials.json.*.refresh_token'] },
  gatewayStore: { ambientCensus: ['secrets/gateway_oauth.json'], ...json, sites: ['secrets/gateway_oauth.json.*.access_token', 'secrets/gateway_oauth.json.*.refresh_token'] },
  otlpPrivateKey: { ambientCensus: ['otel.*.*.tls.client-private-key'], ...actual, sites: ['otel.*.*.tls.client-private-key'] },
  azureFederatedToken: { ambientCensus: ['AZURE_FEDERATED_TOKEN_FILE'], ...actual, sites: ['AZURE_FEDERATED_TOKEN_FILE'] },
  openaiIdentityToken: { ambientCensus: ['OPENAI_IDENTITY_TOKEN_FILE'], ...actual, sites: ['OPENAI_IDENTITY_TOKEN_FILE'] },
  awsProfile: { ambientCensus: ['model_providers.*.aws (static profile keys)', 'amazon-bedrock-runtime (default chain)', 'AWS role chain', 'AWS chain under a Bedrock login', 'model_providers.*.aws (unselected)', 'AWS chain with an unreadable entry'], ...actual, sites: ['aws config and credentials: aws_secret_access_key, aws_session_token'] },
  awsTokenFile: { ambientCensus: ['AWS token files'], ...actual, sites: ['web_identity_token_file', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'] },
  awsSsoCache: { ambientCensus: ['AWS SSO token cache'], ...json, sites: ['SSO cache accessToken', 'SSO cache refreshToken', 'SSO cache clientSecret'] },
  awsLoginCache: { ambientCensus: ['AWS login cache'], ...json, sites: [
    'login cache accessToken', 'login cache accessToken.secretAccessKey', 'login cache accessToken.sessionToken',
    'login cache refreshToken', 'login cache idToken', 'login cache dpopKey',
  ] },
  googleAccount: { ambientCensus: ['Google Cloud credential file (Vertex)', 'Google Cloud credential file (impersonated source)', 'gcloud application default credentials'], ...json, sites: [
    'service_account.private_key', 'authorized_user.client_secret', 'authorized_user.refresh_token', 'authorized_user.rapt_token',
    'external_account_authorized_user.client_secret', 'external_account_authorized_user.refresh_token',
    'external_account_authorized_user.token', 'external_account.client_secret', 'impersonated_service_account.source_credentials',
  ] },
  googleSubjectText: { ambientCensus: ['GOOGLE_APPLICATION_CREDENTIALS'], ...actual, sites: ['google credential_source.file (text)'] },
  googleSubjectJson: { ambientCensus: ['Google subject token (JSON format)'], ...json, sites: ['google credential_source.file (selected JSON field)'] },
  googleExecutable: { ambientCensus: ['Google executable output file'], ...json, sites: ['google credential_source.executable.output_file: id_token, saml_response'] },
  googleHeader: { ambientCensus: ['Google external account headers'], ...configured, grammar: 'literal-header', httpHeader: true, written: ['json'], sites: ['google credential_source.headers'] },
  googlePrivateKey: { ambientCensus: ['Google certificate key', 'Google certificate key (gcloud context-aware variable)'], ...actual, sites: ['certificate_config.json cert_configs.workload.key_path', 'GKE workload credential bundle'] },
  gcloudProxy: { ambientCensus: ['gcloud configurations', 'gcloud installation properties'], ...actual, sites: ['gcloud properties proxy/password'] },
  gcloudAccessToken: { ...actual, sites: ['CLOUDSDK_AUTH_ACCESS_TOKEN_FILE', 'gcloud properties auth/access_token_file'] },
} as const satisfies Readonly<Record<string, Source>>;

export type CodexCredentialSourceKey = keyof typeof CODEX_CREDENTIAL_SOURCES;

export type CodexSourcesWith<Encoding extends CodexCredentialEncoding> = {
  [Key in CodexCredentialSourceKey]: Encoding extends typeof CODEX_CREDENTIAL_SOURCES[Key]['written'][number] ? Key : never
}[CodexCredentialSourceKey];

export type CodexSourcesStartingWith<Encoding extends CodexCredentialEncoding> = {
  [Key in CodexCredentialSourceKey]: typeof CODEX_CREDENTIAL_SOURCES[Key]['written'] extends readonly [Encoding, ...CodexCredentialEncoding[]] ? Key : never
}[CodexCredentialSourceKey];

/** Ambient paths with a distinct native-read or protection outcome in the supporting census. */
export const CODEX_AMBIENT_UNTRACED_SITES = {
  authFile: 'auth.json (unread)',
  agentIdentity: 'auth.json (agent identity)',
  personalAccessToken: 'auth.json (personal access token)',
  authEphemeral: 'cli_auth_credentials_store (ephemeral)',
  authKeyring: 'cli_auth_credentials_store (keyring)',
  authAuto: 'cli_auth_credentials_store (auto)',
  remotePlugin: 'features.remote_plugin',
  exchangedAccessToken: 'CODEX_ACCESS_TOKEN (exchanged token)',
  oauthAuto: 'mcp_oauth_credentials_store (auto)',
  oauthKeyring: 'mcp_oauth_credentials_store (keyring)',
  exchangedEnterprise: 'mcp_enterprise_managed_auth (exchanged token)',
  awsCommand: 'model_providers.*.aws (command)',
  awsRuntime: 'model_providers.*.aws (run-time credentials)',
  awsUnread: 'model_providers.*.aws (unread)',
  secureConnect: 'Google SecureConnect certificate command',
  gcloud: 'model_providers.* (gcloud)',
  gcloudDefault: 'model_providers.gcp (gcloud)',
  encryptedSecrets: 'secrets/*.age (encrypted)',
  managedHeaderInjection: 'requirements.network.header_injections[].headers',
  configServerOAuth: 'requirements.config_server.oauth (keyring)',
  configServerOAuthUrls: 'requirements.config_server.oauth endpoint URLs (unread)',
  gatewayOAuth: 'model_providers.*.gateway_oauth (keyring)',
  environmentsFile: 'environments.toml (unread)',
  agentRoles: 'agents/*.toml',
  exchangedIdentity: 'OPENAI_IDENTITY_TOKEN_FILE (exchanged token)',
  spiffe: 'SPIFFE_ENDPOINT_SOCKET (workload identity)',
} as const;

/** Ambient placements whose outcome depends on loader selection rather than an individual learned value. */
export const CODEX_AMBIENT_SELECTION_CENSUS = {
  learned: ['features.remote_plugin (cached bundles)', 'features.remote_plugin (no backend login)'],
  ordinary: ['AWS placeholders', 'Azure identity', '.netrc and git credentials'],
} as const;
