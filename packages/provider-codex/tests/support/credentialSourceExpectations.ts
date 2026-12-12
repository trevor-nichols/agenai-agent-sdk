// Independent item 6 expectations from the checklist and the recorded Codex and library readers.
// The fixture builders consume this declaration and do not import the provider's source table.
export type Origin = 'actual' | 'configured' | 'declared' | 'public';
export type Grammar = 'scalar' | 'variable' | 'literal-header' | 'filled-header' | 'redacted-header' | 'managed-header' | 'redacted-scalar' | 'scheme-scalar';
export type Encoding = 'json' | 'toml' | 'dotenv' | 'percent' | 'form';
type Policy = readonly [origin: Origin, grammar: Grammar, minimum: number, written: readonly Encoding[]];

const raw: Policy = ['actual', 'scalar', 8, []];
const json: Policy = ['actual', 'scalar', 8, ['json']];
const logical: Policy = ['configured', 'scalar', 1, ['toml']];
const literalToml: Policy = ['configured', 'literal-header', 8, ['toml']];
const literalJson: Policy = ['configured', 'literal-header', 8, ['json']];
const filled: Policy = ['actual', 'filled-header', 8, ['dotenv']];
const variable: Policy = ['actual', 'variable', 1, ['dotenv']];
const policy = (rule: Policy, ...sites: string[]) => ({
  origin: rule[0], grammar: rule[1], minimum: rule[2], written: rule[3],
  // Only a wire HTTP header gets the first-word rule. A name alone never designates that position.
  httpHeader: sites.every((site) => site === 'requirements.browserUse.extension.requestHeaders[].value' || /(?:^OTEL_EXPORTER_OTLP.*_HEADERS$|\.(?:env_http_headers|http_headers|headers)$)/u.test(site)),
  sites,
});

export const EXPECTED_CREDENTIAL_SOURCES = {
  application: policy(['declared', 'scalar', 1, []], 'credentials.apiKey', 'extraSecretValues'),
  decryptedKey: policy(['actual', 'scalar', 1, []], 'decrypted PEM block'),
  nativeVariable: policy(variable, 'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK', 'CODEX_CONNECTORS_TOKEN',
    'CODEX_GUARDIAN_DECISIONS_API_KEY', 'AZURE_CLIENT_SECRET', 'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN', 'NODE_REPL_AUTH_TOKEN'),
  libraryVariable: policy(['actual', 'scalar', 8, ['dotenv']], 'AWS_SECRET_ACCESS_KEY', 'SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'CLOUDSDK_PROXY_PASSWORD'),
  designatedVariable: policy(['actual', 'variable', 1, ['dotenv']],
    'model_providers.*.env_key', 'mcp_servers.*.bearer_token_env_var', 'plugins.codex.*.bearer_token_env_var',
    'features.network_proxy.credentials.*.env', 'profiles.*.features.network_proxy.credentials.*.env',
    'features.multi_agent_v2.message_board_remote.bearer_token_env_var', 'profiles.*.features.multi_agent_v2.message_board_remote.bearer_token_env_var',
    'permissions.*.network.mitm.actions.*.inject_request_headers.*.secret_env_var',
    'permissions.*.network.mitm.actions.*.aws_sigv4.secret_access_key.env_var',
    'permissions.*.network.mitm.actions.*.aws_sigv4.session_token.env_var',
    'permissions.*.network.mitm.actions.*.body_secret_substitution.replacements.*.secret.env_var'),
  dotenvAssignment: policy(['actual', 'scalar', 8, ['dotenv']], 'CODEX_HOME/.env assignment'),
  dotenvConstituent: policy(['actual', 'scalar', 1, ['dotenv']], 'CODEX_HOME/.env substitution'),
  dotenvPercentConstituent: policy(['actual', 'scalar', 8, ['percent', 'dotenv']], 'CODEX_HOME/.env substitution into an encoded header or password'),
  proxyPassword: policy(['actual', 'scalar', 8, ['percent', 'dotenv']], 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'WS_PROXY', 'WSS_PROXY', 'FTP_PROXY',
    'YARN_HTTP_PROXY', 'YARN_HTTPS_PROXY', 'NPM_CONFIG_HTTP_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'NPM_CONFIG_PROXY', 'BUNDLE_HTTP_PROXY', 'BUNDLE_HTTPS_PROXY',
    'PIP_PROXY', 'DOCKER_HTTP_PROXY', 'DOCKER_HTTPS_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'ws_proxy', 'wss_proxy', 'ftp_proxy',
    'npm_config_http_proxy', 'npm_config_https_proxy', 'npm_config_proxy'),
  proxyBasic: policy(raw, 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'),
  oauthBasic: policy(['actual', 'scalar', 1, []], 'MCP and enterprise OAuth configured client pairs'),
  publicUrlPart: policy(['public', 'scalar', 8, []], 'proxy.url.username', 'proxy.url.query', 'environments.*.url.username',
    'environments.*.url.query', 'model_providers.*.model_catalog_url.username'),
  otlpList: policy(['configured', 'filled-header', 8, ['percent', 'dotenv']],
    'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS'),
  mcpEnvironmentHeader: policy(filled, 'mcp_servers.*.env_http_headers', 'plugins.codex.*.env_http_headers'),
  modelEnvironmentHeader: policy(filled, 'model_providers.*.env_http_headers'),
  forwardedVariable: policy(filled, 'mcp_servers.*.env_vars', 'plugins.codex.*.env_vars', 'plugins.agent.*.env_vars'),
  modelBearer: policy(logical, 'model_providers.*.experimental_bearer_token'),
  messageBoardBearer: policy(logical, 'features.multi_agent_v2.message_board_remote.bearer_token', 'profiles.*.features.multi_agent_v2.message_board_remote.bearer_token'),
  mcpClientSecret: policy(logical, 'mcp_servers.*.oauth.client_secret'),
  enterpriseClientSecret: policy(logical, 'mcp_enterprise_managed_auth.idp.client_secret'),
  mcpLiteral: policy(literalToml, 'mcp_servers.*.http_headers'),
  processEnvironment: policy(literalToml, 'mcp_servers.*.env', 'shell_environment_policy.set'),
  redactedMap: policy(['configured', 'redacted-header', 8, ['toml']], 'model_providers.*.http_headers',
    'otel.exporter.*.headers', 'otel.trace_exporter.*.headers', 'otel.metrics_exporter.*.headers'),
  managedHeader: policy(['configured', 'managed-header', 8, ['toml']],
    'requirements.browserUse.extension.requestHeaders[].value',
    'requirements.network_proxy.header_injections[].headers', 'requirements.experimental_network.header_injections[].headers',
    'requirements.permissions.network.header_injections[].headers'),
  modelQueryParameter: policy(['configured', 'redacted-header', 8, ['toml']], 'model_providers.*.query_params'),
  redactedArgument: policy(['configured', 'redacted-scalar', 8, ['toml']], 'model_providers.*.auth.args', 'model_providers.*.aws.credential_export.args',
    'model_providers.*.aws.auth_refresh.args', 'model_providers.*.gateway_oauth.credential_export.args'),
  catalogUrl: policy(['configured', 'redacted-scalar', 8, ['toml']], 'model_providers.*.model_catalog_url'),
  oauthUrl: policy(['public', 'scalar', 8, ['toml']], 'model_providers.*.gateway_oauth endpoint URLs', 'requirements.config_server.oauth endpoint URLs'),
  catalogPassword: policy(['configured', 'scalar', 8, ['percent', 'toml']], 'model_providers.*.model_catalog_url.password', 'OAuth endpoint and resource URL passwords'),
  catalogQuery: policy(['configured', 'scheme-scalar', 8, ['form', 'toml']], 'model_providers.*.model_catalog_url.query', 'OAuth endpoint and resource URL query values'),
  pluginClientSecret: policy(['configured', 'scalar', 1, ['json']], 'plugins.codex.*.oauth.client_secret'),
  pluginLiteral: policy(literalJson, 'plugins.codex.*.http_headers', 'plugins.agent.*.headers'),
  pluginEnvironment: policy(literalJson, 'plugins.codex.*.env', 'plugins.agent.*.env'),
  environmentsBearer: policy(logical, 'environments.*.auth_bearer_token'),
  environmentsMap: policy(literalToml, 'environments.*.env'),
  environmentsUrl: policy(['public', 'scalar', 8, ['toml']], 'environments.*.url'),
  environmentsPassword: policy(['configured', 'scalar', 8, ['percent', 'toml']], 'environments.*.url.password'),
  authStore: policy(json, 'auth.json.OPENAI_API_KEY', 'auth.json.tokens.id_token', 'auth.json.tokens.access_token', 'auth.json.tokens.refresh_token',
    'auth.json.agent_identity', 'auth.json.agent_identity.agent_private_key', 'auth.json.personal_access_token',
    'auth.json.bedrock_api_key.api_key', 'auth.json.bedrock_access_keys.secret_access_key', 'auth.json.bedrock_access_keys.session_token'),
  identityClaims: policy(json, 'AgentIdentityJwtClaims.agent_private_key'),
  oauthStore: policy(json, '.credentials.json.*.access_token', '.credentials.json.*.refresh_token'),
  gatewayStore: policy(json, 'secrets/gateway_oauth.json.*.access_token', 'secrets/gateway_oauth.json.*.refresh_token'),
  otlpPrivateKey: policy(raw, 'otel.*.*.tls.client-private-key'),
  azureFederatedToken: policy(raw, 'AZURE_FEDERATED_TOKEN_FILE'),
  openaiIdentityToken: policy(raw, 'OPENAI_IDENTITY_TOKEN_FILE'),
  awsProfile: policy(raw, 'aws config and credentials: aws_secret_access_key, aws_session_token'),
  awsTokenFile: policy(raw, 'web_identity_token_file', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE'),
  awsSsoCache: policy(json, 'SSO cache accessToken', 'SSO cache refreshToken', 'SSO cache clientSecret'),
  awsLoginCache: policy(json, 'login cache accessToken', 'login cache accessToken.secretAccessKey', 'login cache accessToken.sessionToken',
    'login cache refreshToken', 'login cache idToken', 'login cache dpopKey'),
  googleAccount: policy(json, 'service_account.private_key', 'authorized_user.client_secret', 'authorized_user.refresh_token', 'authorized_user.rapt_token',
    'external_account_authorized_user.client_secret', 'external_account_authorized_user.refresh_token',
    'external_account_authorized_user.token', 'external_account.client_secret', 'impersonated_service_account.source_credentials'),
  googleSubjectText: policy(raw, 'google credential_source.file (text)'),
  googleSubjectJson: policy(json, 'google credential_source.file (selected JSON field)'),
  googleExecutable: policy(json, 'google credential_source.executable.output_file: id_token, saml_response'),
  googleHeader: policy(literalJson, 'google credential_source.headers'),
  googlePrivateKey: policy(raw, 'certificate_config.json cert_configs.workload.key_path', 'GKE workload credential bundle'),
  gcloudProxy: policy(raw, 'gcloud properties proxy/password'),
  gcloudAccessToken: policy(raw, 'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE', 'gcloud properties auth/access_token_file'),
};

export type ExpectedSource = keyof typeof EXPECTED_CREDENTIAL_SOURCES;
