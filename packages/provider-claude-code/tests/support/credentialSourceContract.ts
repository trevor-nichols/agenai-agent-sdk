// Item 6 and D59, the recorded 2.1.328/2.1.332 ambient stores and expansion sites, and Claude Code's
// authentication and environment references. This is the test oracle for the native input contract.

type Origin = 'raw' | 'configured';
type Spelling = 'decoded' | 'json' | 'percent';
type Grammar = 'declared' | 'documented' | 'opaque' | 'documented-url' | 'url' | 'environment' | 'header' | 'filled-header'
  | 'header-map' | 'otlp-map' | 'substitution';

interface Policy {
  readonly origin: Origin;
  readonly spellings: readonly Spelling[];
  readonly grammar: Grammar;
}

const expect = <const Keys extends readonly string[]>(keys: Keys, origin: Origin, spellings: readonly Spelling[], grammar: Grammar) =>
  Object.fromEntries(keys.map((key) => [key, { origin, spellings, grammar }])) as Record<Keys[number], Policy>;

// Startup uses documented variable values literally. Cloud and runner variables are literal store entries at D59's floor.
export const documentedKeys = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN', 'MCP_CLIENT_SECRET',
] as const;
// Precautions only. The joined spellings do not establish three additional vendor readers.
export const joinedSpellings = [
  'ANTHROPIC_UNIX_SOCKETANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_WORK_IDANTHROPIC_WORK_SECRET',
  'AWS_ACCESS_KEY_IDS3_SECRET_ACCESS_KEYAWS_SECRET_ACCESS_KEYS3_REGIONAWS_REGIONS3_ENDPOINTAWS_ENDPOINTS3_BUCKETAWS_BUCKETAWS_SESSION_TOKEN',
] as const;
export const ambientKeys = [
  'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'AWS_SECURITY_TOKEN', 'AWS_SESSION_TOKEN', 'AZURE_CLIENT_CERTIFICATE_PASSWORD',
  'AZURE_CLIENT_SECRET', 'IDENTITY_HEADER', 'MSI_SECRET', 'AZURE_PASSWORD', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'AGENT_PROXY_AUTH_TOKEN', 'ANTHROPIC_ENVIRONMENT_KEY',
  'ANTHROPIC_WEBHOOK_SIGNING_KEY', 'ANTHROPIC_WORK_SECRET', 'CLAUDE_BG_CLAIM_AUTH', 'CLAUDE_BG_PTY_AUTH', 'CLAUDE_BG_RV_AUTH',
  'CLAUDE_BG_SESSION_CREDENTIAL', 'CLAUDE_BRIDGE_OAUTH_TOKEN', 'CLAUDE_CODE_ARTIFACTS_API_TOKEN', 'CLAUDE_CODE_GATEWAY_TOKEN',
  'CLAUDE_CODE_HFI_BEARER_TOKEN', 'CLAUDE_CODE_MARKETPLACE_LOGIN_PASSWORD', 'CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN',
  'CLAUDE_CODE_MEMORY_API_TOKEN', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_CODE_SESSION_IDENTITY_TOKEN', 'CLAUDE_CODE_SESSIONS_OAUTH_TOKEN',
  'CLAUDE_CODE_SHELL_HANDOVER_KEY', 'CLAUDE_CODE_SLACK_TAG_TOKEN',
  'CLAUDE_TRUSTED_DEVICE_TOKEN', 'CLOUDSDK_AUTH_ACCESS_TOKEN', 'ENVIRONMENT_SERVICE_KEY', 'GH_ENTERPRISE_TOKEN', 'GH_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN', 'GITHUB_TOKEN', 'MCP_XAA_IDP_CLIENT_SECRET', 'S3_SECRET_ACCESS_KEY',
  'SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET', 'SELF_HOSTED_RUNNER_POOL_SECRET',
  ...joinedSpellings,
] as const;

const documentedUrls = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_FOUNDRY_BASE_URL',
  'HTTP_PROXY', 'HTTPS_PROXY'] as const;
const libraryUrls = [
  'ALL_PROXY', 'ANTHROPIC_AWS_BASE_URL', 'ANTHROPIC_BEDROCK_MANTLE_BASE_URL', 'ANTHROPIC_GOOGLE_CLOUD_BASE_URL',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AZURE_AUTHORITY_HOST', 'AZURE_POD_IDENTITY_AUTHORITY_HOST',
  'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_CODE_HTTPS_PROXY', 'CLAUDE_CODE_HTTP_PROXY', 'CLAUDE_CODE_MODEL_CATALOG_URL', 'CLAUDE_CODE_REMOTE_SDK_URL',
  'CLAUDE_RUNNER_API_BASE_URL', 'MCP_OAUTH_CLIENT_METADATA_URL', 'SELF_HOSTED_RUNNER_AGENT_PROXY_URL', 'SESSION_INGRESS_URL', 'all_proxy',
  'grpc_proxy', 'http_proxy', 'https_proxy', 'IDENTITY_ENDPOINT', 'IMDS_ENDPOINT', 'MSI_ENDPOINT', 'BUN_CRASH_REPORT_URL',
] as const;
export const urlVariables = [...documentedUrls, ...libraryUrls] as const;
export const customHeaders = ['ANTHROPIC_CUSTOM_HEADERS'] as const;
export const otlpHeaders = ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
  'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS'] as const;
export const secureFields = [
  'claude.secureStorage.accessToken', 'claude.secureStorage.refreshToken', 'claude.secureStorage.clientSecret', 'claude.secureStorage.idToken',
  'claude.secureStorage.jwt', 'claude.secureStorage.idpRefreshToken', 'claude.secureStorage.trustedDeviceToken',
  'claude.secureStorage.mcpDiscoveryCacheKey', 'claude.secureStorage.pluginSecrets', 'claude.secureStorage.session',
  'claude.secureStorage.lastBinding', 'claude.secureStorage.bearer',
] as const;

const json = ['decoded', 'json'] as const;
const url = ['decoded', 'percent', 'json'] as const;
const text = ['decoded'] as const;

export const expectedCredentialSources = {
  ...expect(documentedKeys, 'raw', json, 'documented'),
  ...expect(ambientKeys, 'raw', json, 'opaque'),
  ...expect(documentedUrls, 'raw', url, 'documented-url'),
  ...expect(libraryUrls, 'raw', url, 'url'),
  // The environment fields carry structured maps, so item 6's configured-header rules apply to their entries.
  ...expect(customHeaders, 'configured', json, 'header-map'),
  ...expect(otlpHeaders, 'configured', url, 'otlp-map'),
  ...expect(['option.apiKey', 'option.extraSecretValues', 'key.unlocked'], 'raw', json, 'declared'),
  ...expect(['settings.env', 'global.env', 'settings.report.env', 'mcp.env', 'lsp.env'], 'configured', json, 'environment'),
  ...expect(['settings.env.url', 'global.env.url', 'settings.report.env.url'], 'configured', url, 'url'),
  ...expect(['mcp.header', 'mcp.connection.header', 'hook.header', 'google.source.headers'], 'configured', json, 'header'),
  ...expect(['mcp.report.header'], 'raw', json, 'filled-header'),
  ...expect(['mcp.commandOrArg', 'lsp.string', 'monitor.command'], 'configured', json, 'substitution'),
  ...expect(['mcp.pluginOption'], 'raw', json, 'substitution'),
  ...expect(['mcp.url', 'hook.url', 'google.source.url'], 'configured', url, 'url'),
  ...expect(['mcp.report.url'], 'raw', url, 'url'),
  ...expect(['mcp.query'], 'configured', url, 'environment'),
  ...expect([
    ...secureFields, 'global.primaryApiKey', 'claude.login.unclassified', 'claude.device.privateKeyPkcs8B64',
    'anthropic.access_token', 'anthropic.refresh_token', 'claude.snapshot.accessToken', 'claude.snapshot.gatewayToken',
    'claude.socket.claimAuth', 'claude.socket.ptyAuth', 'claude.socket.rvAuth', 'aws.sso.accessToken', 'aws.sso.refreshToken',
    'aws.sso.clientSecret', 'aws.login.secretAccessKey', 'aws.login.sessionToken', 'aws.login.refreshToken', 'aws.login.dpopKey',
    'google.clientSecret', 'google.refreshToken', 'google.privateKey', 'google.subjectToken.json', 'google.cachedResponse.id_token',
    'google.cachedResponse.saml_response',
  ], 'raw', json, 'opaque'),
  ...expect([
    'anthropic.identityTokenFile', 'claude.remoteTokenFile', 'claude.ingressTokenFile', 'claude.runnerKeyFile', 'claude.runnerProof',
    'aws.profile.aws_secret_access_key', 'aws.profile.aws_session_token', 'aws.webIdentityTokenFile', 'aws.containerAuthorizationTokenFile', 'azure.federatedTokenFile',
    'azure.certificateKey', 'claude.mtlsKey', 'otel.clientKey', 'google.certificateKey', 'google.subjectToken.text', 'google.cachedResponse.text',
  ], 'raw', text, 'opaque'),
} satisfies Record<string, Policy>;

export type TestCredentialSource = keyof typeof expectedCredentialSources;

/** Native routes whose fixture writes JSON containing the effective value. */
export const jsonStores: ReadonlySet<TestCredentialSource> = new Set([
  ...secureFields, ...customHeaders, ...otlpHeaders,
  'settings.env', 'global.env', 'settings.report.env', 'settings.env.url', 'global.env.url', 'settings.report.env.url',
  'mcp.header', 'mcp.env', 'mcp.url', 'hook.header', 'hook.url', 'lsp.env', 'google.source.headers', 'google.source.url',
  'global.primaryApiKey', 'claude.login.unclassified', 'claude.device.privateKeyPkcs8B64', 'anthropic.access_token', 'anthropic.refresh_token',
  'claude.snapshot.accessToken', 'claude.snapshot.gatewayToken', 'claude.socket.claimAuth', 'claude.socket.ptyAuth', 'claude.socket.rvAuth',
  'aws.sso.accessToken', 'aws.sso.refreshToken', 'aws.sso.clientSecret', 'aws.login.secretAccessKey', 'aws.login.sessionToken',
  'aws.login.refreshToken', 'aws.login.dpopKey', 'google.clientSecret', 'google.refreshToken', 'google.privateKey',
  'google.subjectToken.json', 'google.cachedResponse.id_token', 'google.cachedResponse.saml_response',
]);

/** The reader order follows each native source shape, including selectors that distinguish reports from definitions. */
export const expectedCredentialReaders: Readonly<Record<string, readonly string[]>> = {
  'ambientAws.ts': [
    "ambientSecrets: 'aws.profile.aws_secret_access_key'", "ambientSecrets: 'aws.profile.aws_session_token'",
    "ambientSecrets: 'aws.webIdentityTokenFile'", "ambientSecrets: 'aws.containerAuthorizationTokenFile'", "ambientJsonSecrets: 'aws.sso.accessToken'", "ambientJsonSecrets: 'aws.sso.refreshToken'",
    "ambientJsonSecrets: 'aws.sso.clientSecret'", "ambientJsonSecrets: 'aws.login.secretAccessKey'", "ambientJsonSecrets: 'aws.login.sessionToken'",
    "ambientJsonSecrets: 'aws.login.refreshToken'", "ambientJsonSecrets: 'aws.login.dpopKey'",
  ],
  'ambientAzure.ts': ["ambientKeyFile: 'azure.certificateKey'", "ambientSecrets: 'azure.federatedTokenFile'", "ambientSecrets: 'AZURE_CLIENT_SECRET'",
    "ambientSecrets: 'AZURE_PASSWORD'"],
  'ambientClaude.ts': [
    'ambientSecrets: source', "ambientJsonSecrets: 'anthropic.access_token'", "ambientJsonSecrets: 'anthropic.refresh_token'",
    "token: 'anthropic.identityTokenFile'", "ambientJsonSecrets: 'anthropic.access_token'", "ambientJsonSecrets: 'anthropic.refresh_token'",
    "token: 'anthropic.identityTokenFile'", "ambientSecrets: 'claude.remoteTokenFile'", "ambientSecrets: 'claude.ingressTokenFile'",
    "ambientSecrets: 'claude.runnerProof'", "token: 'claude.runnerKeyFile'", "ambientJsonSecrets: 'claude.snapshot.accessToken'",
    "ambientJsonSecrets: 'claude.snapshot.gatewayToken'", "ambientJsonSecrets: 'claude.socket.claimAuth'",
    "ambientJsonSecrets: 'claude.socket.ptyAuth'", "ambientJsonSecrets: 'claude.socket.rvAuth'",
  ],
  'ambientClaudeLogin.ts': [
    'ambientJsonSecrets: source', 'leafSecrets: source', "ambientJsonSecrets: 'claude.device.privateKeyPkcs8B64'", "leafSecrets: 'claude.login.unclassified'",
    'leafSecrets: claudeCodeSecureStorageSource(key)', "ambientJsonSecrets: 'global.primaryApiKey'",
  ],
  // The secrets Claude Code's token requests re-encode: MCP OAuth, cross-app access and the gateways (ms001-lead-evidence.md C1, C2).
  'ambientClaudeTokens.ts': [
    "ambientJsonSecrets: 'claude.secureStorage.clientSecret'", "ambientJsonSecrets: 'claude.secureStorage.refreshToken'",
    "ambientJsonSecrets: 'claude.secureStorage.clientSecret'", "ambientJsonSecrets: 'claude.secureStorage.clientSecret'",
    "ambientJsonSecrets: 'claude.secureStorage.idToken'", "ambientJsonSecrets: 'claude.secureStorage.idpRefreshToken'",
    "ambientJsonSecrets: 'claude.secureStorage.refreshToken'", "ambientJsonSecrets: 'claude.secureStorage.idpRefreshToken'",
  ],
  'ambientGoogle.ts': [
    'ambientSecrets: source', "shown: 'google.subjectToken.text'", "ambientJsonSecrets: 'google.subjectToken.json'",
    "ambientKeyFile: 'google.certificateKey'", "ambientSecrets: 'google.cachedResponse.text'", "ambientSecrets: 'google.cachedResponse.text'",
    "ambientSecrets: 'google.cachedResponse.text'", "ambientJsonSecrets: 'google.cachedResponse.saml_response'",
    "ambientJsonSecrets: 'google.cachedResponse.id_token'", "ambientSecrets: 'google.clientSecret'",
    "claudeCodeUrlSecrets: 'google.source.url'", "claudeCodeCredentialEntry: 'google.source.headers'", "claudeCodeCredentialEntry: 'google.source.headers'",
    "claudeCodeCredentialEntry: 'google.source.headers'",
    "ambientJsonSecrets: 'google.clientSecret'", "ambientJsonSecrets: 'google.clientSecret'",
    "ambientJsonSecrets: 'google.refreshToken'", "ambientKeyFile: 'google.privateKey'",
  ],
  'ambientGoogleShapes.ts': [
    "ambientKeyFile: 'google.privateKey'", "ambientJsonSecrets: 'google.privateKey'", "ambientJsonSecrets: 'google.privateKey'",
  ],
  'ambientMtls.ts': ["ambientKeyFile: 'claude.mtlsKey'", "ambientKeyFile: 'otel.clientKey'"],
  'ambientReader.ts': [
    'claudeCodeOpaqueSecrets: source', 'claudeCodeOpaqueSecrets: source', 'claudeCodeOpaqueSecrets: source', "claudeCodeDeclaredValue: 'option.extraSecretValues'",
    'claudeCodeOpaqueSecrets: source', 'claudeCodeOpaqueSecrets: source', 'ambientSecrets: source',
  ],
  'configurationFiles.ts': ['claudeCodeCredentialSyntax: CLAUDE_CODE_SUBSTITUTION_ORIGINS.plugin'],
  'configuredCredentials.ts': [
    'claudeCodeUrlSecrets: `${source}.url`', 'claudeCodeCredentialEntry: source',
    // A controlled query reads only the effective report. Ordinary queries retain their separate file layers.
    "readEnvironment: 'settings.report.env'", "readEnvironment: 'global.env'",
    "readEnvironment: report.settingsEnv ? 'settings.report.env' : 'settings.env'",
  ],
  'credentialUrls.ts': [
    'claudeCodeUrlCredential: source', "claudeCodeUrlCredential: substitutions.length ? 'mcp.query' : source",
    'claudeCodeOpaqueSecrets: name', 'claudeCodeUrlSecrets: name',
  ],
  'credentialVariables.ts': ['claudeCodeOpaqueSecrets: name', "claudeCodeDeclaredValue: 'option.apiKey'", "claudeCodeDeclaredValue: 'key.unlocked'"],
  'environment.ts': ["claudeCodeDeclaredValue: 'option.apiKey'"],
  'expansion.ts': ['claudeCodeCredentialSyntax: origin'],
  'expansionSites.ts': [
    "claudeCodeUrlSecrets: 'hook.url'", "claudeCodeCredentialEntry: 'hook.header'", "claudeCodeCredentialEntry: 'lsp.env'",
    "claudeCodeCredentialSubstitution: 'lsp.string'", "claudeCodeCredentialSubstitution: 'monitor.command'",
  ],
  'serverSecrets.ts': [
    "claudeCodeCredentialEntry: 'mcp.connection.header'", "claudeCodeCredentialEntry: 'mcp.report.header'",
    "claudeCodeCredentialSyntax: CLAUDE_CODE_CREDENTIAL_SOURCES['mcp.report.header'].origin",
    "claudeCodeCredentialSyntax: CLAUDE_CODE_CREDENTIAL_SOURCES['mcp.report.header'].origin",
    "claudeCodeCredentialEntry: position.map === 'headers' ? 'mcp.header' : 'mcp.env'",
    "claudeCodeCredentialSubstitution: 'mcp.commandOrArg'", "claudeCodeUrlSecrets: urlExpansion === undefined ? 'mcp.report.url' : 'mcp.url'",
  ],
};

export const expectedSubstitutionOrigins = { launch: 'raw', settings: 'configured', default: 'configured', plugin: 'raw' } as const;

/** A few native transformations have no reversible spelling (Basic credentials, URL serialization, and converted keys). */
export const expectedCredentialDerivations: Readonly<Record<string, readonly string[]>> = {
  // msal-node writes every token-request body value with encodeURIComponent (ms001-lead-evidence.md C3).
  'ambientAzure.ts': [
    "claudeCodeLearnedForms(ambientSecrets('AZURE_CLIENT_SECRET', env.AZURE_CLIENT_SECRET), bodyValue)",
    "claudeCodeLearnedForms(ambientSecrets('AZURE_PASSWORD', env.AZURE_PASSWORD), bodyValue)",
  ],
  'ambientClaudeLogin.ts': ['claudeCodeLearnedForms([stored], () => pems)'],
  // A Basic token with its own client ID, and the form fields, of each stored secret Claude Code's token requests send.
  'ambientClaudeTokens.ts': [
    'claudeCodeFormCredentialForms(secret)', "claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.refreshToken', record, 'refreshToken'))",
    'claudeCodeLearnedForms(secret.slice(0, 1), sdkBasic(id))',
    'claudeCodeFormCredentialForms(secret)', 'claudeCodeLearnedForms(secret.slice(0, 1), sdkBasic(id))', 'claudeCodeLearnedForms(secret.slice(0, 1), crossAppBasic(id))',
    'claudeCodeFormCredentialForms(secret)', 'claudeCodeLearnedForms(secret.slice(0, 1), sdkBasic(clientId))',
    "claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.idToken', record, 'idToken'))",
    "claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.idpRefreshToken', gateway, 'idpRefreshToken'))",
    "claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.refreshToken', grant, 'refreshToken'))",
    "claudeCodeFormCredentialForms(ambientJsonSecrets('claude.secureStorage.idpRefreshToken', hybrid, 'idpRefreshToken'))",
  ],
  'ambientGoogle.ts': [
    'claudeCodeJsonCredentialForms(ambientSecrets(source, ...values))',
    "claudeCodeFormCredentialForms(shown('google.subjectToken.text', text))",
    "claudeCodeFormCredentialForms(ambientJsonSecrets('google.subjectToken.json', parsed, field, truthyString))",
    "claudeCodeFormCredentialForms(ambientJsonSecrets('google.cachedResponse.saml_response', response, 'saml_response', truthyString))",
    "claudeCodeFormCredentialForms(ambientJsonSecrets('google.cachedResponse.id_token', response, 'id_token', truthyString))",
    "claudeCodeLearnedForms(ambientSecrets('google.clientSecret', truthyString(secret)), (value) => [Buffer.from(`${user}:${value}`, 'utf8').toString('base64')])",
    'claudeCodeFormCredentialForms(refreshToken)', 'claudeCodeFormCredentialForms(clientSecret)',
  ],
  'ambientReader.ts': ['claudeCodeJsonCredentialForms(claudeCodeOpaqueSecrets(source, convert(value)), credentialFieldSpelling(owner, key))', "claudeCodeLearnedForms([claudeCodeDeclaredValue('option.extraSecretValues', value)], () => [ ...[...value.matchAll(ANY_BLOCK)].map((match) => match[0]), ...ambientPrivateKeys(value).flatMap((block) => forms(block, passphrases, locked))])"],
  // Both the report-only and file-backed paths retain the canonical JSON spelling.
  'configuredCredentials.ts': ['claudeCodeJsonCredentialForms(values)', 'claudeCodeJsonCredentialForms(values)'],
  'credentialUrls.ts': ['claudeCodeLearnedForms([entry], () => forms)'],
  'credentialVariables.ts': [
    "claudeCodeJsonCredentialForms(forms.filter((form) => form.endsWith('\\n')) .map((form) => claudeCodeDeclaredValue('key.unlocked', form)))",
    "claudeCodeLearnedForms([exact], (value) => [new URLSearchParams([['v', value]]).toString().slice(2)], 'query')",
    'claudeCodeJsonCredentialForms(values, written)',
  ],
  'environment.ts': ['claudeCodeJsonCredentialForms([...values])'],
};
