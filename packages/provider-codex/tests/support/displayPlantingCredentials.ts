import type { CodexJsonValue } from '../../src/node/protocol.js';
import { CONFIGURED_API_KEY } from './displayCredentialInstance.js';

/** One synthetic credential per way Codex accepts one through the provider. */
export const PLANTED_CREDENTIALS = Object.freeze({
  /** The instance's `credentials.apiKey`, which Codex receives as `OPENAI_API_KEY`. */
  apiKey: CONFIGURED_API_KEY,
  /** `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` in the environment the instance gives Codex. */
  codexApiKey: 'codex-api-synthetic-0123456789abcdef',
  accessToken: 'codex-access-synthetic-0123456789abcdef',
  openAiEnvironment: 'openai-env-synthetic-0123456789abcdef',
  bedrockBearer: 'bedrock-bearer-synthetic-0123456789abcdef',
  awsSecret: 'bedrock-access-secret-synthetic-0123456789abcdef',
  awsSession: 'bedrock-session-synthetic-0123456789abcdef',
  connectors: 'connectors-synthetic-0123456789abcdef',
  guardian: 'guardian-synthetic-0123456789abcdef',
  azure: 'azure-synthetic-0123456789abcdef',
  noise: 'noise-synthetic-0123456789abcdef',
  application: 'mcp-literal-synthetic-0123456789abcdef',
  /**
   * Variables Codex's own `config/read` names: `env_key`, `bearer_token_env_var` and `env_http_headers`.
   */
  namedVariable: 'provider-key-synthetic-0123456789abcdef',
  bearerVariable: 'mcp-bearer-synthetic-0123456789abcdef',
  headerVariable: 'header-env-synthetic-0123456789abcdef',
  substitutedHeader: 'header-key-synthetic-0123456789abcdef',
  /** OTLP keys the application declares because Codex's effective configuration masks their values. */
  referencedVariable: 'otlp-token-synthetic-0123456789abcdef',
  exporterVariable: 'otlp-team-synthetic-0123456789abcdef',
  /**
   * Literals in Codex's configuration: `experimental_bearer_token`, the token after an auth scheme in an
   * authorization header and in another header, and an MCP OAuth client secret.
   */
  literalBearer: 'provider-bearer-synthetic-0123456789abcdef',
  literalHeader: 'header-static-synthetic-0123456789abcdef',
  schemeHeader: 'header-scheme-synthetic-0123456789abcdef',
  clientSecret: 'oauth-secret-synthetic-0123456789abcdef',
  /** The token after a first word that is no listed scheme (`Bot`), which in a Proxy-Authorization header is its scheme. */
  unlistedSchemeHeader: 'header-bot-synthetic-0123456789abcdef',
});
const NAMED_VARIABLE = 'SYNTHETIC_PROVIDER_API_KEY';
export const CREDENTIALS: readonly string[] = Object.values(PLANTED_CREDENTIALS);

/**
 * Ordinary values beside the credentials, each as long as one: in the environment under names a pattern would
 * take for credentials, and in configuration under names with no credential term.
 */
export const ORDINARY_VALUES: readonly string[] = CREDENTIALS.map((credential, index) => `plain-value-${index}-`.padEnd(credential.length, 'q'));
/**
 * Run the complete matrix by default. A foreground verification campaign can assign disjoint route
 * subsets to test workers without changing which locations, placements or framings each route runs.
 */
export function matrixCredentialRoutes(harnessLoginOnly = false): readonly (readonly [string, string])[] {
  const selection = process.env.AGEN_AI_CODEX_PLANTING_PART;
  const match = selection?.match(/^(\d+)\/(\d+)$/u);
  const [part, total] = match ? [Number(match[1]), Number(match[2])] : [1, 1];
  if ((selection !== undefined && !match) || part < 1 || part > total || total > CREDENTIALS.length) {
    throw new Error('Invalid Codex credential planting part.');
  }
  return CREDENTIALS.flatMap((credential, index) => (
    (index % total === part - 1 && (!harnessLoginOnly || credential !== PLANTED_CREDENTIALS.apiKey))
      ? [[credential, ORDINARY_VALUES[index]!] as const] : []
  ));
}

export const ORDINARY_ENV = Object.fromEntries(['KEYBINDINGS_PROFILE', 'TOKENIZER_NAME', 'SECRET_SANTA_NAME', 'GCM_CREDENTIAL_STORE', 'PASSWORD_HINT_TEXT', 'SYNTHETIC_REGION_KEY']
  .map((name, index) => [name, ORDINARY_VALUES[index]!]));

/** The planted credentials an instance holds: without the configured key, Codex's own login leaves the others. */
export function instanceCredentials(harnessLogin = false): readonly string[] {
  const inactive = harnessLogin ? PLANTED_CREDENTIALS.apiKey : PLANTED_CREDENTIALS.openAiEnvironment;
  return CREDENTIALS.filter((credential) => credential !== inactive);
}

export const PLANTED_ENV = {
  CODEX_API_KEY: PLANTED_CREDENTIALS.codexApiKey,
  // A token in CODEX_ACCESS_TOKEN is a login Codex exchanges at run time, which makes protection partial; the
  // planted token goes through a variable Codex reads the same way that is no login.
  NODE_REPL_AUTH_TOKEN: PLANTED_CREDENTIALS.accessToken,
  OPENAI_API_KEY: PLANTED_CREDENTIALS.openAiEnvironment,
  AWS_BEARER_TOKEN_BEDROCK: PLANTED_CREDENTIALS.bedrockBearer,
  AWS_ACCESS_KEY_ID: 'bedrock-access-id-synthetic-0123456789abcdef',
  AWS_SECRET_ACCESS_KEY: PLANTED_CREDENTIALS.awsSecret,
  AWS_SESSION_TOKEN: PLANTED_CREDENTIALS.awsSession,
  CODEX_CONNECTORS_TOKEN: PLANTED_CREDENTIALS.connectors,
  CODEX_GUARDIAN_DECISIONS_API_KEY: PLANTED_CREDENTIALS.guardian,
  AZURE_CLIENT_SECRET: PLANTED_CREDENTIALS.azure,
  CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN: PLANTED_CREDENTIALS.noise,
  [NAMED_VARIABLE]: PLANTED_CREDENTIALS.namedVariable,
  SYNTHETIC_MCP_TOKEN: PLANTED_CREDENTIALS.bearerVariable,
  SYNTHETIC_HEADER_TOKEN: PLANTED_CREDENTIALS.headerVariable,
  SYNTHETIC_HEADER_KEY: PLANTED_CREDENTIALS.substitutedHeader,
  ...ORDINARY_ENV,
};

/**
 * Configuration entries that name or hold each configured credential, as Codex's `config/read` returns them, beside
 * ordinary ones. Every value of a map Codex types `RedactedString` is a credential, so ordinary values sit elsewhere.
 */
export const PLANTED_CONFIGURATION = {
  model_providers: { synthetic: {
    name: 'Synthetic', env_key: NAMED_VARIABLE, experimental_bearer_token: PLANTED_CREDENTIALS.literalBearer,
    http_headers: { Authorization: `Bearer ${PLANTED_CREDENTIALS.literalHeader}`, 'Proxy-Authorization': `Bot ${PLANTED_CREDENTIALS.unlistedSchemeHeader}` },
    env_http_headers: { 'X-Api-Key': 'SYNTHETIC_HEADER_KEY' },
  } },
  mcp_servers: { synthetic: {
    url: 'https://mcp.example.com/mcp', bearer_token_env_var: 'SYNTHETIC_MCP_TOKEN', env_http_headers: { authorization: 'SYNTHETIC_HEADER_TOKEN' },
    http_headers: {
      'X-Session-Hint': ORDINARY_VALUES[8]!, 'X-Feature-Bucket': ORDINARY_VALUES[6]!, 'X-Gateway-Auth': `bEaReR ${PLANTED_CREDENTIALS.schemeHeader}`,
    },
    env: { REVIEW_TOKEN: PLANTED_CREDENTIALS.application, LOG_LEVEL: 'info', REVIEW_REVISION: ORDINARY_VALUES[7]! },
    oauth: { client_id: 'synthetic-client', client_secret: PLANTED_CREDENTIALS.clientSecret },
  } },
  otel: {
    environment: ORDINARY_VALUES[9]!,
    // Codex 0.167.2 shows every exporter header masked; the values come from the user layer below.
    exporter: { 'otlp-http': { endpoint: 'https://otel.example.com', headers: { authorization: '[redacted]' } } },
    metrics_exporter: { 'otlp-grpc': { endpoint: 'https://otel.example.com', headers: { 'x-honeycomb-team': '[redacted]' } } },
  },
};

/** The user layer (`CODEX_HOME/config.toml`) that sets the exporter headers `config/read` shows masked. */
export const PLANTED_LAYER = [
  '[otel.exporter.otlp-http]', `headers = { authorization = "Bearer ${PLANTED_CREDENTIALS.referencedVariable}" }`,
  '[otel.metrics_exporter.otlp-grpc]', `headers = { "x-honeycomb-team" = "${PLANTED_CREDENTIALS.exporterVariable}" }`, '',
].join('\n');
const LAYER_ORIGIN = { name: { type: 'user', file: '{{cwd}}/.codex/config.toml', profile: null }, version: 'sha256:0' };

/** Codex's recorded configuration, with every configured credential; `{{cwd}}` stands for the instance's directory. */
export function withPlantedConfiguration(configRead: object): CodexJsonValue {
  const recorded = configRead as { config: object; origins?: object };
  return { ...recorded, config: { ...recorded.config, ...PLANTED_CONFIGURATION }, origins: { ...recorded.origins,
    'otel.exporter.otlp-http.headers.authorization': LAYER_ORIGIN, 'otel.metrics_exporter.otlp-grpc.headers.x-honeycomb-team': LAYER_ORIGIN,
  } } as unknown as CodexJsonValue;
}
