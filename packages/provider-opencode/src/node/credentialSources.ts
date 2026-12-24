// ------------------------------------------------------------------------------------------------
//                credentialSources.ts - Credential origin, admission and exact source encodings (item 6)
// ------------------------------------------------------------------------------------------------

import { OPENCODE_INFERRED_MINIMUM, type OpenCodeCredentialEntry, type OpenCodeCredentialSpelling } from './credentialNames.js';
import { OPENCODE_SETTING_CREDENTIAL_MAPS, OPENCODE_SETTING_CREDENTIALS } from './settingCredentials.js';
import { OPENCODE_MCP_SECRET_FIELDS } from './configurationFieldMapping.js';
import type { OpenCodeValueOrigin } from './credentialValue.js';

type Encoding = 'json' | 'percent' | 'ini';
type Policy = Readonly<{
  origin: 'raw' | 'configured';
  minimum: 1 | typeof OPENCODE_INFERRED_MINIMUM;
  grammar: 'scalar' | 'header' | 'map';
  written: readonly Encoding[];
  references?: 'npm';
  /** Interpret a scheme only if the exact spelling contains it without surrounding padding. */
  literalScheme?: true;
  /** The consumer retains a line ending in the credential it reads. */
  keepsLineEnding?: true;
  declared?: true;
  names?: readonly string[];
  prefixes?: readonly string[];
}>;

const floor = OPENCODE_INFERRED_MINIMUM;
const raw = { origin: 'raw', minimum: floor, grammar: 'scalar', written: [] } as const satisfies Policy;
const configured = { ...raw, origin: 'configured' } as const satisfies Policy;
const rawJson = { ...raw, written: ['json'] } as const satisfies Policy;
const configuredJson = { ...configured, written: ['json'] } as const satisfies Policy;
const headerJson = { ...configuredJson, grammar: 'header' } as const satisfies Policy;
const mapJson = { ...configuredJson, grammar: 'map' } as const satisfies Policy;
const file = { ...raw, keepsLineEnding: true } as const satisfies Policy;
const stored = { ...rawJson, keepsLineEnding: true } as const satisfies Policy;
const providerFields = [...OPENCODE_SETTING_CREDENTIALS, ...OPENCODE_SETTING_CREDENTIAL_MAPS.map((name) => `${name}/*`)];
export const OPENCODE_WEBSOCKET_PROXY_VARIABLES = ['WSS_PROXY', 'WS_PROXY', 'wss_proxy', 'ws_proxy'] as const;

/**
 * The sources allowed to teach an instance. Every source can carry decoded text and its canonical JSON rendering.
 * `written` admits source spellings beyond that rendering, projected from the same decoded value.
 */
export const OPENCODE_CREDENTIAL_SOURCES = {
  application: { ...raw, minimum: 1, declared: true },
  providerEnvironment: { ...raw, declared: true },
  serverPassword: { ...raw, minimum: 1 },
  documentedVariable: { ...raw, minimum: 1, names: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'ALIBABA_API_KEY', 'DIGITALOCEAN_API_KEY',
    'DO_INFERENCE_API_KEY', 'META_API_KEY', 'MOONSHOTAI_API_KEY', 'TOGETHER_AI_API_KEY', 'TYPESAFE_API_KEY', 'VERCEL_OIDC_TOKEN', 'ZAI_API_KEY', 'CF_AIG_TOKEN',
    'ARK_API_KEY', 'BYTEPLUS_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'DEEPGRAM_API_KEY',
    'OPENCODE_PASSWORD', 'OPENCODE_SERVER_PASSWORD', 'OPENCODE_SSH_ASKPASS_TOKEN'] },
  designatedVariable: raw,
  configuredEnvironmentCredential: { ...configuredJson, minimum: 1 },
  configuredEnvironmentValue: configuredJson,
  savedAccountReport: { ...file, literalScheme: true, minimum: 1 },
  savedAccountMetadata: { ...file, literalScheme: true, minimum: 1, grammar: 'map' },
  mcpOAuthBasic: { ...raw, minimum: 1 },
  mcpOAuthForm: { ...raw, minimum: 1, literalScheme: true, written: ['percent'] },
  providerReport: { ...configured, literalScheme: true, names: providerFields },
  resolvedProviderReport: { ...raw, literalScheme: true, names: providerFields },
  baseUrlExpansion: raw,
  configurationField: { ...configuredJson, literalScheme: true, minimum: 1, names: [...providerFields, ...OPENCODE_MCP_SECRET_FIELDS] },
  resolvedConfigurationField: { ...raw, literalScheme: true, minimum: 1 },
  configurationHeader: headerJson,
  resolvedConfigurationHeader: { ...raw, grammar: 'header' },
  configurationMap: mapJson,
  resolvedConfigurationMap: { ...raw, grammar: 'map' },
  configuredUrlQuery: { ...mapJson, written: ['json', 'percent', 'ini'] },
  rawUrlQuery: { ...rawJson, grammar: 'map', written: ['json', 'percent'] },
  credentialSubstitution: { ...rawJson, minimum: 1 },
  inferredSubstitution: rawJson,
  credentialFileExpression: { ...configuredJson, minimum: 1 },
  inferredFileExpression: configuredJson,
  libraryVariable: { ...raw, prefixes: ['AWS_BEARER_TOKEN_'], names: [
    'AWS_SESSION_TOKEN', 'AWS_CONTAINER_AUTHORIZATION_TOKEN',
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_AWS_API_KEY', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'ANTHROPIC_IDENTITY_TOKEN',
    'OPENAI_ADMIN_KEY', 'OPENAI_WEBHOOK_SECRET', 'AZURE_OPENAI_API_KEY',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
    'CLAUDE_BRIDGE_OAUTH_TOKEN', 'CLAUDE_TRUSTED_DEVICE_TOKEN', 'CLAUDE_CODE_ARTIFACTS_API_TOKEN', 'CLAUDE_CODE_HFI_BEARER_TOKEN',
    'CLAUDE_CODE_MCP_SERVE_AUTH_TOKEN', 'CLAUDE_CODE_MEMORY_API_TOKEN', 'CLAUDE_CODE_SLACK_TAG_TOKEN', 'AGENT_PROXY_AUTH_TOKEN',
    'CLAUDE_BG_CLAIM_AUTH', 'CLAUDE_BG_PTY_AUTH', 'CLAUDE_BG_RV_AUTH',
    'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'SIGSTORE_ID_TOKEN', 'CLOUDSDK_PROXY_PASSWORD', 'OSC7577_TOKEN',
  ] },
  settingsVariable: configuredJson,
  handoffVariable: rawJson,
  libraryCredentialFile: { ...file, names: ['ANTHROPIC_IDENTITY_TOKEN_FILE', 'CLAUDE_SESSION_INGRESS_TOKEN_FILE', 'CLAUDE_CODE_HOST_CREDS_FILE',
    'CLAUDE_CODE_CLIENT_KEY', ...['', 'TRACES_', 'METRICS_', 'LOGS_'].map((signal) => `OTEL_EXPORTER_OTLP_${signal}CLIENT_KEY`)] },
  hostCredential: stored,
  hostEnvironment: { ...stored, grammar: 'map' },
  handoffToken: { ...stored, names: ['CLAUDE_BG_AUTH_SNAPSHOT_PATH', 'CLAUDE_BG_SOCKET_TOKENS_PATH'] },
  ptyHandoffEnvironment: { ...stored, names: ['OPENCODE_PTY_HANDOFF'] },
  otlpHeader: { ...headerJson, written: ['percent', 'json'], names: ['', 'TRACES_', 'METRICS_', 'LOGS_'].map((signal) => `OTEL_EXPORTER_OTLP_${signal}HEADERS`) },
  anthropicHeader: { ...headerJson, names: ['ANTHROPIC_CUSTOM_HEADERS'] },
  inheritedProxy: { ...raw, written: ['percent'], names: ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
    ...OPENCODE_WEBSOCKET_PROXY_VARIABLES,
    'NPM_CONFIG_PROXY', 'NPM_CONFIG_HTTP_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'npm_config_proxy', 'npm_config_https_proxy', 'CLAUDE_CODE_HTTP_PROXY',
    'CLAUDE_CODE_HTTPS_PROXY'] },
  proxyBasic: raw,
  serviceProxy: { ...rawJson, written: ['percent', 'json'] },
  settingsProxy: { ...configuredJson, written: ['percent', 'json'] },
  handoffProxy: { ...rawJson, written: ['percent', 'json'] },
  npmEnvironment: { ...configured, literalScheme: true, references: 'npm' },
  npmConfiguration: { ...configured, literalScheme: true, written: ['json', 'ini'], references: 'npm' },
  npmSubstitution: { ...file, literalScheme: true },
  npmExpandedField: { ...file, literalScheme: true, references: 'npm' },
  npmBasic: raw,
  npmKeyFile: file,
  npmRawProxy: { ...raw, written: ['percent'], references: 'npm' },
  npmConfiguredProxy: { ...configured, written: ['percent', 'json', 'ini'], references: 'npm' },
  awsProfile: { ...raw, names: ['aws_access_key_id', 'aws_secret_access_key', 'aws_session_token'] },
  awsTokenFile: { ...file, literalScheme: true },
  awsCache: stored,
  googleField: { ...stored, written: ['json', 'percent'], literalScheme: true, names: ['private_key', 'client_secret', 'refresh_token'] },
  googleBasic: raw,
  googleTokenFile: { ...file, written: ['percent'], literalScheme: true },
  googleJsonToken: { ...stored, written: ['json', 'percent'], literalScheme: true },
  googleHeader: { ...headerJson, keepsLineEnding: true },
  googlePrivateKeyFile: file,
  openCodeAuth: { ...stored, literalScheme: true },
  openCodeAuthMetadata: { ...stored, literalScheme: true, grammar: 'map' },
  servicePassword: stored,
  serviceBasic: raw,
  serviceEnvironment: { ...mapJson, keepsLineEnding: true },
  serviceUnknownField: stored,
  claudeCredential: stored,
  claudeGatewayRefresh: { ...file, written: ['percent'] },
  claudeDeviceKey: rawJson,
  claudePrimaryApiKey: { ...stored, names: ['primaryApiKey'] },
  claudeMcpHeader: { ...headerJson, keepsLineEnding: true },
  claudeMcpEnvironment: { ...mapJson, keepsLineEnding: true },
  claudeSettingsEnvironment: { ...mapJson, keepsLineEnding: true },
  servicePtyTicket: stored,
  tunnelCredential: raw,
  ptyDaemonToken: { ...stored, names: ['token'] },
  machineIdentity: raw,
  clusterToken: raw,
} as const satisfies Readonly<Record<string, Policy>>;

type Source = keyof typeof OPENCODE_CREDENTIAL_SOURCES;
type SourcesWithGrammar<G extends Policy['grammar']> = {
  [S in Source]: (typeof OPENCODE_CREDENTIAL_SOURCES)[S]['grammar'] extends G ? S : never;
}[Source];

export type OpenCodeScalarSource = SourcesWithGrammar<'scalar'>;
export type OpenCodeEntrySource = SourcesWithGrammar<'header' | 'map'>;
export type OpenCodeWrittenCredential<E extends Encoding = Encoding> = OpenCodeCredentialSpelling & Readonly<{ encoding: E }>;
type SpellingOf<S extends Source> = OpenCodeWrittenCredential<(typeof OPENCODE_CREDENTIAL_SOURCES)[S]['written'][number]>;
type Spelled<S extends Source> = Readonly<{ source: S; spellings?: readonly SpellingOf<S>[];
  origin?: OpenCodeValueOrigin | 'ambiguous' }>;
type Entry = Pick<OpenCodeCredentialEntry, 'name' | 'mode'> & Readonly<{ nameKind?: 'environment' | 'field' | 'query';
  npmReferenceText?: string }>;
type ScalarValue<S extends OpenCodeScalarSource> = (typeof OPENCODE_CREDENTIAL_SOURCES)[S] extends { references: 'npm' }
  ? Readonly<{ value: string; referenceText: string | undefined; authorization?: never }>
  : Readonly<{ value: unknown; referenceText?: never; authorization?: string;
    /** The original file text when the consumer trims it before use. */
    fileText?: string }>;

export type OpenCodeCredentialObservation =
  | { [S in OpenCodeScalarSource]: Spelled<S> & ScalarValue<S> & Readonly<{ entry?: never }> }[OpenCodeScalarSource]
  | { [S in OpenCodeEntrySource]: Spelled<S> & Readonly<{ value: string; entry: Entry; referenceText?: never }> }[OpenCodeEntrySource];

export type OpenCodeLearnCredential = (observation: OpenCodeCredentialObservation) => void;
