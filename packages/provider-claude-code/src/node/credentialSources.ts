/** Variables whose whole value is a credential. */
export const CLAUDE_CODE_SIGN_IN_VARIABLES = Object.freeze([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN',
  'AWS_BEARER_TOKEN_BEDROCK',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'MCP_CLIENT_SECRET',
] as const);

/**
 * URL-valued variables whose userinfo or query Claude Code or a bundled library sends (a base URL, a proxy, a credential endpoint, the
 * Bun runtime's crash-report address), every release's, each held to its release's record by tests/ambientSweep.test.ts: the literal URL
 * rule learns their password and credential-named query values, Claude's own documented ones' password at any length and the rest at the
 * floor. A URL Claude only inspects (`APP_URL`), rejects with userinfo or a query, or hands to a library that sends neither (the AWS SDK's
 * `AWS_ENDPOINT_URL`, the OTLP exporters' endpoints) is not judged.
 */
export const CLAUDE_CODE_DOCUMENTED_URL_VARIABLES = Object.freeze(['ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL', 'HTTP_PROXY', 'HTTPS_PROXY'] as const);
export const CLAUDE_CODE_URL_VARIABLES = Object.freeze([...CLAUDE_CODE_DOCUMENTED_URL_VARIABLES, 'ALL_PROXY', 'ANTHROPIC_AWS_BASE_URL',
  'ANTHROPIC_BEDROCK_MANTLE_BASE_URL', 'ANTHROPIC_GOOGLE_CLOUD_BASE_URL', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AZURE_AUTHORITY_HOST', 'AZURE_POD_IDENTITY_AUTHORITY_HOST', 'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_HTTPS_PROXY', 'CLAUDE_CODE_HTTP_PROXY',
  'CLAUDE_CODE_MODEL_CATALOG_URL', 'CLAUDE_CODE_REMOTE_SDK_URL', 'CLAUDE_RUNNER_API_BASE_URL', 'MCP_OAUTH_CLIENT_METADATA_URL',
  'SELF_HOSTED_RUNNER_AGENT_PROXY_URL', 'SESSION_INGRESS_URL', 'all_proxy', 'grpc_proxy', 'http_proxy', 'https_proxy', 'IDENTITY_ENDPOINT',
  'IMDS_ENDPOINT', 'MSI_ENDPOINT', 'BUN_CRASH_REPORT_URL'] as const);

/**
 * Credential variables Claude Code documents no use for: those only a bundled cloud library reads, the undocumented ones Claude's
 * own remote, background and runner environments set, and the GitHub tokens it reads for its GitHub host. Learned at the literal
 * rule's 8-character floor, so a placeholder such as LocalStack's `test` stays ordinary text.
 */
export const CLAUDE_CODE_AMBIENT_VARIABLES = Object.freeze([
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SECURITY_TOKEN',
  'AWS_SESSION_TOKEN',
  'AZURE_CLIENT_CERTIFICATE_PASSWORD',
  'AZURE_CLIENT_SECRET',
  // @azure/msal-node's managed identity: the App Service and Service Fabric endpoint secrets it sends (a computed `env[...]` read).
  'IDENTITY_HEADER',
  'MSI_SECRET',
  'AZURE_PASSWORD',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'AGENT_PROXY_AUTH_TOKEN',
  'ANTHROPIC_ENVIRONMENT_KEY',
  'ANTHROPIC_WEBHOOK_SIGNING_KEY',
  'ANTHROPIC_WORK_SECRET',
  'CLAUDE_BG_CLAIM_AUTH',
  'CLAUDE_BG_PTY_AUTH',
  'CLAUDE_BG_RV_AUTH',
  'CLAUDE_BG_SESSION_CREDENTIAL',
  'CLAUDE_BRIDGE_OAUTH_TOKEN',
  'CLAUDE_CODE_ARTIFACTS_API_TOKEN',
  'CLAUDE_CODE_GATEWAY_TOKEN',
  'CLAUDE_CODE_HFI_BEARER_TOKEN',
  'CLAUDE_CODE_MARKETPLACE_LOGIN_PASSWORD',
  'CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN',
  'CLAUDE_CODE_MEMORY_API_TOKEN',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'CLAUDE_CODE_SESSION_IDENTITY_TOKEN',
  'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN',
  'CLAUDE_CODE_SHELL_HANDOVER_KEY',
  'CLAUDE_CODE_SLACK_TAG_TOKEN',
  'CLAUDE_TRUSTED_DEVICE_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN',
  'ENVIRONMENT_SERVICE_KEY',
  'GH_ENTERPRISE_TOKEN',
  'GH_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITHUB_TOKEN',
  'MCP_XAA_IDP_CLIENT_SECRET',
  'S3_SECRET_ACCESS_KEY',
  'SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET',
  'SELF_HOSTED_RUNNER_POOL_SECRET',
  // Ambiguous raw matches in the 2.1.351 Linux executable. Protect these exact supplied spellings at
  // the ambient floor, without assuming the runtime reads them or inferring other names by splitting.
  'ANTHROPIC_UNIX_SOCKETANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_WORK_IDANTHROPIC_WORK_SECRET',
  'AWS_ACCESS_KEY_IDS3_SECRET_ACCESS_KEYAWS_SECRET_ACCESS_KEYS3_REGIONAWS_REGIONS3_ENDPOINTAWS_ENDPOINTS3_BUCKETAWS_BUCKETAWS_SESSION_TOKEN',
] as const);

/** Header maps (`Name: Value` lines), each header classified by `claudeCodeHeaderSecrets`. */
export const CLAUDE_CODE_HEADER_MAP_VARIABLES = Object.freeze(['ANTHROPIC_CUSTOM_HEADERS'] as const);

/** The OTLP exporters' header maps (`name=value` pairs), sent with every export; each header classified by `claudeCodeHeaderSecrets`. */
export const CLAUDE_CODE_OTEL_HEADER_VARIABLES = Object.freeze(['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS'] as const);

/** Every variable a probe must not receive. */
export const CLAUDE_CODE_PROBE_STRIPPED_VARIABLES = Object.freeze([...CLAUDE_CODE_SIGN_IN_VARIABLES, ...CLAUDE_CODE_AMBIENT_VARIABLES,
  ...CLAUDE_CODE_HEADER_MAP_VARIABLES, ...CLAUDE_CODE_OTEL_HEADER_VARIABLES]);

type Rule = Readonly<{
  origin: 'raw' | 'configured';
  spellings: readonly ('decoded' | 'json' | 'percent')[];
  grammar: 'opaque' | 'declared' | 'documented' | 'environment' | 'substitution' | 'header' | 'filled-header'
    | 'header-map' | 'otlp-map' | 'url' | 'documented-url';
}>;

const rows = <const Names extends readonly string[], const Policy extends Rule>(names: Names, rule: Policy) =>
  Object.fromEntries(names.map((name) => [name, rule])) as Readonly<Record<Names[number], Policy>>;

const json = ['decoded', 'json'] as const;
const url = ['decoded', 'percent', 'json'] as const;
const text = ['decoded'] as const;

export const CLAUDE_CODE_SECURE_STORAGE_SECRET_FIELDS = ['accessToken', 'refreshToken', 'clientSecret', 'idToken', 'jwt',
  'idpRefreshToken', 'trustedDeviceToken', 'mcpDiscoveryCacheKey', 'pluginSecrets', 'session', 'lastBinding', 'bearer'] as const;
type StorageSecretField = typeof CLAUDE_CODE_SECURE_STORAGE_SECRET_FIELDS[number];
export const claudeCodeSecureStorageSource = (field: StorageSecretField) => `claude.secureStorage.${field}` as const;

export function claudeCodeIsSecureStorageSecret(field: string): field is StorageSecretField {
  return CLAUDE_CODE_SECURE_STORAGE_SECRET_FIELDS.some((name) => name === field);
}

/** The origin, written spellings and value grammar of every credential reader. */
export const CLAUDE_CODE_CREDENTIAL_SOURCES = Object.freeze({
  ...rows(CLAUDE_CODE_SIGN_IN_VARIABLES, { origin: 'raw', spellings: json, grammar: 'documented' }),
  ...rows(CLAUDE_CODE_AMBIENT_VARIABLES, { origin: 'raw', spellings: json, grammar: 'opaque' }),
  ...rows(CLAUDE_CODE_URL_VARIABLES, { origin: 'raw', spellings: url, grammar: 'url' }),
  ...rows(CLAUDE_CODE_DOCUMENTED_URL_VARIABLES, { origin: 'raw', spellings: url, grammar: 'documented-url' }),
  ...rows(CLAUDE_CODE_HEADER_MAP_VARIABLES, { origin: 'configured', spellings: json, grammar: 'header-map' }),
  ...rows(CLAUDE_CODE_OTEL_HEADER_VARIABLES, { origin: 'configured', spellings: url, grammar: 'otlp-map' }),
  'option.apiKey': { origin: 'raw', spellings: json, grammar: 'declared' },
  'option.extraSecretValues': { origin: 'raw', spellings: json, grammar: 'declared' },
  'key.unlocked': { origin: 'raw', spellings: json, grammar: 'declared' },
  'settings.env': { origin: 'configured', spellings: json, grammar: 'environment' },
  'global.env': { origin: 'configured', spellings: json, grammar: 'environment' },
  'settings.report.env': { origin: 'configured', spellings: json, grammar: 'environment' },
  'settings.env.url': { origin: 'configured', spellings: url, grammar: 'url' },
  'global.env.url': { origin: 'configured', spellings: url, grammar: 'url' },
  'settings.report.env.url': { origin: 'configured', spellings: url, grammar: 'url' },
  'mcp.header': { origin: 'configured', spellings: json, grammar: 'header' },
  'mcp.report.header': { origin: 'raw', spellings: json, grammar: 'filled-header' },
  'mcp.connection.header': { origin: 'configured', spellings: json, grammar: 'header' },
  'mcp.env': { origin: 'configured', spellings: json, grammar: 'environment' },
  'mcp.commandOrArg': { origin: 'configured', spellings: json, grammar: 'substitution' },
  'mcp.pluginOption': { origin: 'raw', spellings: json, grammar: 'substitution' },
  'mcp.url': { origin: 'configured', spellings: url, grammar: 'url' },
  'mcp.report.url': { origin: 'raw', spellings: url, grammar: 'url' },
  'mcp.query': { origin: 'configured', spellings: url, grammar: 'environment' },
  'hook.header': { origin: 'configured', spellings: json, grammar: 'header' },
  'hook.url': { origin: 'configured', spellings: url, grammar: 'url' },
  'lsp.env': { origin: 'configured', spellings: json, grammar: 'environment' },
  'lsp.string': { origin: 'configured', spellings: json, grammar: 'substitution' },
  'monitor.command': { origin: 'configured', spellings: json, grammar: 'substitution' },
  'google.source.headers': { origin: 'configured', spellings: json, grammar: 'header' },
  'google.source.url': { origin: 'configured', spellings: url, grammar: 'url' },
  'global.primaryApiKey': { origin: 'raw', spellings: json, grammar: 'opaque' },
  ...rows([
    ...CLAUDE_CODE_SECURE_STORAGE_SECRET_FIELDS.map(claudeCodeSecureStorageSource),
    'claude.login.unclassified', 'claude.device.privateKeyPkcs8B64', 'anthropic.access_token', 'anthropic.refresh_token',
    'claude.snapshot.accessToken', 'claude.snapshot.gatewayToken', 'claude.socket.claimAuth', 'claude.socket.ptyAuth', 'claude.socket.rvAuth',
    'aws.sso.accessToken', 'aws.sso.refreshToken', 'aws.sso.clientSecret', 'aws.login.secretAccessKey', 'aws.login.sessionToken',
    'aws.login.refreshToken', 'aws.login.dpopKey', 'google.clientSecret', 'google.refreshToken', 'google.privateKey',
    'google.subjectToken.json', 'google.cachedResponse.id_token', 'google.cachedResponse.saml_response',
  ], { origin: 'raw', spellings: json, grammar: 'opaque' }),
  ...rows([
    'anthropic.identityTokenFile', 'claude.remoteTokenFile', 'claude.ingressTokenFile', 'claude.runnerKeyFile', 'claude.runnerProof',
    'aws.profile.aws_secret_access_key', 'aws.profile.aws_session_token', 'aws.webIdentityTokenFile', 'aws.containerAuthorizationTokenFile',
    'azure.federatedTokenFile', 'azure.certificateKey', 'claude.mtlsKey', 'otel.clientKey',
    'google.certificateKey', 'google.subjectToken.text', 'google.cachedResponse.text',
  ], { origin: 'raw', spellings: text, grammar: 'opaque' }),
} as const satisfies Record<string, Rule>);

export type CredentialSource = keyof typeof CLAUDE_CODE_CREDENTIAL_SOURCES;
type SourceOf<Grammar extends Rule['grammar']> = {
  [Source in CredentialSource]: typeof CLAUDE_CODE_CREDENTIAL_SOURCES[Source]['grammar'] extends Grammar ? Source : never;
}[CredentialSource];

export type CredentialUrlVariable = typeof CLAUDE_CODE_URL_VARIABLES[number];
export type CredentialUrlSource = SourceOf<'url' | 'documented-url'>;
export type CredentialOpaqueSource = SourceOf<'opaque' | 'documented'>;
export type CredentialEntrySource = SourceOf<'environment' | 'header' | 'filled-header'>;
export type CredentialSubstitutionSource = SourceOf<'substitution'>;

/** The origin of inserted environment values is fixed by the layer that supplied them. */
export const CLAUDE_CODE_SUBSTITUTION_ORIGINS = Object.freeze({
  launch: 'raw',
  settings: 'configured',
  default: 'configured',
  plugin: CLAUDE_CODE_CREDENTIAL_SOURCES['mcp.pluginOption'].origin,
} as const);

/** A parallel syntax string identifies references while the original text retains every byte. */
export function claudeCodeCredentialSyntax(origin: 'raw' | 'configured', value: string): string {
  return origin === 'raw' ? value.replaceAll('$', '.') : value;
}
