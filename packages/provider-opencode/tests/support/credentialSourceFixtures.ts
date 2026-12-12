import type { OpenCodeScriptedScenario } from '../../src/testing/index.js';
import { savedMcpAccount } from './oauthSpellings.js';
import type { Source } from './credentialSourceExpectations.js';
export { credentialSourceContract, requiredCredentialNames, requiredCredentialShapes, sourceContract, type Source } from './credentialSourceExpectations.js';

/** Public certificate generated for the offline ADC fixture. */
export const CREDENTIAL_FIXTURE_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBFTCByKADAgECAhRuxwjIbYMja9TCkB/Na7x7hBL+3TAFBgMrZXAwKjEoMCYG
A1UEAwwfdGVzdC12YWx1ZS0wMDAwLWZpeHR1cmUuaW52YWxpZDAgFw0yNjExMjgw
MjMwMThaGA8yMTI2MTEwNDAyMzAxOFowKjEoMCYGA1UEAwwfdGVzdC12YWx1ZS0w
MDAwLWZpeHR1cmUuaW52YWxpZDAqMAUGAytlcAMhACW0UnGe/1Og5X8hA3yZTI31
W1sGecynseGt9T0+GDrRMAUGAytlcANBANbZ8Uc4AviwOeJZimqKk9Z1KQcmPnPA
tWh3zHPdg+bE1Q4xUmy/kb+HHOZMh2K2hzcaG11ffbrzxeBS267x2Q8=
-----END CERTIFICATE-----
`;

type Environment = Readonly<Record<string, string>>;
type Config = Readonly<Record<string, unknown>>;
export type CredentialFixture = Readonly<{
  files?: Readonly<Record<string, string>>;
  host?: Readonly<Record<string, string>>;
  env?: Environment;
  credentials?: { providerEnv: Environment };
  declared?: readonly string[];
  password?: string;
  scenario?: Partial<OpenCodeScriptedScenario>;
}>;
export type CredentialPlant = Readonly<{
  value: string;
  json: string;
  percent: string;
  ini: string;
  header: string;
  mixed: boolean;
  spelling: 'decoded' | 'json' | 'percent' | 'ini';
}>;

const settings = 'home/.claude/settings.json';
const service = 'home/.config/opencode/service.json';
const adc = 'home/.config/gcloud/application_default_credentials.json';
const gcloud = 'home/.config/gcloud';
const state = 'home/.local/state/opencode';
const data = 'home/.local/share/opencode';
const npmrc = 'home/.npmrc';
const variable = '{env:MATRIX_INPUT}';
const reference = '{file:./matrix-value}';
const mcp = (entry: Config) => ({ mcp: { catalog: { type: 'remote', url: 'http://127.0.0.1:1', ...entry } } });
const provider = (options: Config) => ({ provider: { fixture: { options } } });
const map = (value: string, name = 'MATRIX_TOKEN') => ({ mcp: { local: { type: 'local', command: ['fixture'], environment: { [name]: value } } } });
const header = (name: string, value: string) => mcp({ headers: { [name]: value } });
const encoded = (value: string) => JSON.stringify(value).slice(1, -1);

function json(value: unknown, plant: CredentialPlant): string {
  return JSON.stringify(value).replaceAll(encoded(plant.value), () => plant.json);
}
const file = (path: string, value: string): CredentialFixture => ({ files: { [path]: value } });
const jsonFile = (path: string, value: unknown, plant: CredentialPlant): CredentialFixture => file(path, json(value, plant));
const inline = (written: Config, plant: CredentialPlant, reported: Config = written, env: Environment = {}, files?: Readonly<Record<string, string>>): CredentialFixture =>
  ({ env: { OPENCODE_CONFIG_CONTENT: json(written, plant), ...env }, scenario: { config: [{ type: 'document', info: reported }] }, files });
function resolved(plant: CredentialPlant, config: (value: string) => Config): CredentialFixture {
  const template = plant.mixed ? `prefix-${variable}-suffix` : variable;
  return inline(config(template), plant, config(plant.mixed ? `prefix-${plant.value}-suffix` : plant.value), { MATRIX_INPUT: plant.value });
}
function substitution(plant: CredentialPlant, config: (value: string) => Config): CredentialFixture {
  if (plant.spelling === 'json') {
    const template = plant.mixed ? `prefix-${variable}-suffix` : variable;
    const value = plant.mixed ? `prefix-${plant.value}-suffix` : plant.value;
    return inline(config(template), plant, config(value), { MATRIX_INPUT: plant.json });
  }
  const template = plant.mixed ? `prefix-${reference}-suffix` : reference;
  return inline(config(template), plant, config(plant.mixed ? `prefix-${plant.value.trim()}-suffix` : plant.value.trim()), {}, { 'work/matrix-value': plant.value });
}
function fileExpression(plant: CredentialPlant, config: (value: string) => Config): CredentialFixture {
  const expression = `{file:./${plant.spelling === 'json' ? plant.json : plant.value}}-suffix`;
  return inline(config(variable), plant, config(expression.slice(expression.indexOf('}') + 1)), { MATRIX_INPUT: expression });
}

/** An escaped opening brace reaches the JSON parser as a literal, so the file pass never consumes this value. */
export function credentialLiteralFileExpression(source: 'credentialFileExpression' | 'inferredFileExpression',
  plant: CredentialPlant): CredentialFixture {
  const config = (value: string) => source === 'credentialFileExpression' ? provider({ apiKey: value }) : header(plant.header, value);
  return inline(config(variable), plant, config(`{file:./${plant.value}}-suffix`), { MATRIX_INPUT: `\\u007bfile:./${plant.json}}-suffix` });
}

const url = (password: string) => `http://fixture:${password}@127.0.0.1:1`;
const queryUrl = (name: string, value: string) => `http://127.0.0.1:1/?${name}=${value}`;
const npmLine = (key: string, value: string) => `${key}=${value}\n`;
const npmToken = '//localhost/:_authToken';
const handoff = (value: string) => ({ env: { CLAUDE_BG_AUTH_SNAPSHOT_PATH: 'matrix-store' }, files: { 'work/matrix-store': value } } satisfies CredentialFixture);
const auth = (value: Config, plant: CredentialPlant) => jsonFile(`${data}/auth.json`, { fixture: { type: 'api', ...value } }, plant);
const tls = (value: string) => ({ files: { [npmrc]: 'certfile=matrix-cert\nkeyfile=matrix-key\n', 'work/matrix-cert': 'fixture certificate',
  'work/matrix-key': value } });
function jsonEnvironment(value: Environment, plant: CredentialPlant, urlEncoding = false, metadata: Config = {}): string {
  const document = { ...metadata, env: value };
  if (!urlEncoding || plant.spelling !== 'json') return json(document, plant);
  return JSON.stringify(document).replaceAll(plant.percent, () => credentialPlant(plant.percent, plant.header, false, 'json').json);
}
const librarySettings = (value: Environment, plant: CredentialPlant, urlEncoding = false) => file(settings, jsonEnvironment(value, plant, urlEncoding));
const libraryHandoff = (value: Environment, plant: CredentialPlant, urlEncoding = false): CredentialFixture => ({
  env: { CLAUDE_CODE_HOST_CREDS_FILE: 'matrix-store' },
  files: { 'work/matrix-store': jsonEnvironment(value, plant, urlEncoding, { expiresAt: null, pid: process.pid, procStart: 1 }) },
});

export const credentialSourceFixtures = {
  application: ({ value }) => ({ declared: [value] }),
  providerEnvironment: ({ value }) => ({ credentials: { providerEnv: { MATRIX_API_KEY: value } } }),
  serverPassword: ({ value }) => ({ password: value }),
  documentedVariable: ({ value }) => ({ env: { TOGETHER_AI_API_KEY: value } }),
  designatedVariable: ({ value }) => ({ env: { MATRIX_INPUT: value },
    scenario: { integrations: { data: [{ id: 'fixture', methods: [{ type: 'env', names: ['MATRIX_INPUT'] }], connections: [] }] } } }),
  configuredEnvironmentCredential: (plant) => jsonFile(service, { env: { TOGETHER_AI_API_KEY: plant.value } }, plant),
  configuredEnvironmentValue: (plant) => jsonFile(service, { env: { MATRIX_INPUT: plant.value,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { fixture: { env: ['MATRIX_INPUT'] } } }) } }, plant),
  savedAccountReport: ({ value }) => ({ scenario: { savedCredentials: [{ id: 'fixture', value: { type: 'key', key: value } }] } }),
  savedAccountMetadata: ({ value, header }) => ({ scenario: { savedCredentials: [{ id: 'cred_fixture', integrationID: 'azure', label: 'Fixture', active: true,
    value: { type: 'external', methodID: 'azure-cli', metadata: { [header]: value } } }] } }),
  mcpOAuthBasic: ({ value }) => ({ scenario: { savedCredentials: [savedMcpAccount('fixture', {
    serverUrl: 'https://mcp.example.test', client: { client_id: 'fixture', client_secret: value },
  })] } }),
  mcpOAuthForm: ({ value }) => ({ scenario: { savedCredentials: [savedMcpAccount('fixture', {
    serverUrl: 'https://mcp.example.test',
  }, value)] } }),
  providerReport: ({ value }) => ({ scenario: { providers: { data: [{ id: 'fixture', name: 'Fixture', integrationID: 'fixture',
    activation: 'enabled', settings: { apiKey: value } }] } } }),
  resolvedProviderReport: (plant) => {
    const fixture = resolved(plant, (value) => provider({ apiKey: value }));
    const value = plant.mixed ? `prefix-${plant.value}-suffix` : plant.value;
    return { ...fixture, scenario: { ...fixture.scenario, providers: { data: [{ id: 'fixture', integrationID: 'fixture', name: 'Fixture',
      activation: 'enabled', settings: { apiKey: value } }] }, configReads: [{ delayMs: 50 }] } };
  },
  baseUrlExpansion: (plant) => inline(provider({ baseURL: 'http://127.0.0.1:1/${MATRIX_INPUT}' }), plant, undefined, { MATRIX_INPUT: plant.value }),
  configurationField: (plant) => inline(provider({ apiKey: plant.value }), plant),
  resolvedConfigurationField: (plant) => resolved(plant, (value) => provider({ apiKey: value })),
  configurationHeader: (plant) => inline(header(plant.header, plant.value), plant),
  resolvedConfigurationHeader: (plant) => resolved(plant, (value) => header(plant.header, value)),
  configurationMap: (plant) => inline(map(plant.value, plant.header), plant),
  resolvedConfigurationMap: (plant) => resolved(plant, map),
  configuredUrlQuery: (plant) => {
    if (plant.spelling === 'ini') return file(npmrc, npmLine('proxy', queryUrl(plant.header, plant.ini.includes('\\;') ? plant.ini : plant.percent)));
    const address = queryUrl(plant.header, plant.percent);
    const config = { mcp: { fixture: { type: 'remote', url: address } } };
    return inline(config, credentialPlant(plant.percent, plant.header, false, plant.spelling));
  },
  rawUrlQuery: (plant) => libraryHandoff({ HTTPS_PROXY: queryUrl(plant.header, plant.percent) }, plant, true),
  credentialSubstitution: (plant) => substitution(plant, (value) => provider({ apiKey: value })),
  inferredSubstitution: (plant) => substitution(plant, (value) => header(plant.header, value)),
  credentialFileExpression: (plant) => fileExpression(plant, (value) => provider({ apiKey: value })),
  inferredFileExpression: (plant) => fileExpression(plant, (value) => header(plant.header, value)),
  libraryVariable: ({ value }) => ({ env: { ANTHROPIC_AUTH_TOKEN: value } }),
  settingsVariable: (plant) => librarySettings({ ANTHROPIC_AUTH_TOKEN: plant.value }, plant),
  handoffVariable: (plant) => libraryHandoff({ SIGSTORE_ID_TOKEN: plant.value }, plant),
  libraryCredentialFile: ({ value }) => ({ env: { ANTHROPIC_IDENTITY_TOKEN_FILE: 'matrix-value' }, files: { 'work/matrix-value': value } }),
  hostCredential: (plant) => libraryHandoff({ ANTHROPIC_AUTH_TOKEN: plant.value }, plant),
  hostEnvironment: (plant) => libraryHandoff({ [plant.header]: plant.value }, plant),
  handoffToken: (plant) => handoff(json({ gatewayToken: plant.value }, plant)),
  ptyHandoffEnvironment: (plant) => ({ env: { OPENCODE_PTY_HANDOFF: json({ ticket: plant.value }, plant) } }),
  otlpHeader: (plant) => librarySettings({ OTEL_EXPORTER_OTLP_HEADERS: `${plant.header}=${plant.percent}` }, plant, true),
  anthropicHeader: (plant) => librarySettings({ ANTHROPIC_CUSTOM_HEADERS: `${plant.header}: ${plant.value}` }, plant),
  inheritedProxy: ({ percent }) => ({ env: { HTTPS_PROXY: url(percent) } }),
  proxyBasic: ({ percent }) => ({ env: { WSS_PROXY: url(percent) } }),
  serviceProxy: (plant) => file(service, jsonEnvironment({ WSS_PROXY: url(plant.percent) }, plant, true)),
  settingsProxy: (plant) => librarySettings({ HTTPS_PROXY: url(plant.percent) }, plant, true),
  handoffProxy: (plant) => libraryHandoff({ HTTPS_PROXY: url(plant.percent) }, plant, true),
  npmEnvironment: ({ value }) => ({ env: { 'npm_config_//localhost/:_authToken': value } }),
  npmConfiguration: ({ json, ini }) => file(npmrc, npmLine(npmToken, ini === '' ? `"${json}"` : ini)),
  npmSubstitution: ({ value, mixed }) => ({
    ...file(npmrc, mixed ? npmLine('proxy', url('prefix-${MATRIX_INPUT}-suffix')) : npmLine(npmToken, 'prefix-${MATRIX_INPUT}-suffix')),
    env: { MATRIX_INPUT: value },
  }),
  npmExpandedField: ({ value }) => ({ ...file(npmrc, npmLine(npmToken, 'prefix-${MATRIX_INPUT}-suffix')), env: { MATRIX_INPUT: value } }),
  npmBasic: ({ value }) => file(npmrc, npmLine('//localhost/:username', 'fixture') + npmLine('//localhost/:_password', Buffer.from(value).toString('base64'))),
  npmKeyFile: ({ value }) => tls(value),
  npmRawProxy: ({ percent }) => ({ env: { npm_config_http_proxy: url(percent) } }),
  npmConfiguredProxy: (plant) => {
    if (plant.spelling === 'json') return file(npmrc, npmLine('proxy', `"${url(credentialPlant(plant.percent, plant.header, false, 'json').json)}"`));
    return file(npmrc, npmLine('proxy', url(plant.ini.includes('\\;') ? plant.ini : plant.percent)));
  },
  awsProfile: ({ value }) => file('home/.aws/credentials', `[fixture]\naws_session_token = ${value}\n`),
  awsTokenFile: ({ value }) => ({ env: { AWS_WEB_IDENTITY_TOKEN_FILE: 'matrix-value' }, files: { 'work/matrix-value': value } }),
  awsCache: (plant) => jsonFile('home/.aws/sso/cache/fixture.json', { refreshToken: plant.value }, plant),
  googleField: (plant) => jsonFile(adc, { type: 'authorized_user', client_id: 'fake', client_secret: 'fake', refresh_token: plant.value }, plant),
  googleBasic: (plant) => jsonFile(adc, { type: 'external_account', audience: 'fixture-audience',
    client_id: 'fixture', client_secret: plant.value, credential_source: { url: 'http://127.0.0.1:1/token' } }, plant),
  googleTokenFile: ({ value }) => ({ files: { [adc]: JSON.stringify({ type: 'external_account', audience: 'fixture-audience',
    credential_source: { file: 'matrix-token' } }),
    'work/matrix-token': value } }),
  googleJsonToken: (plant) => ({ files: { [adc]: JSON.stringify({ type: 'external_account', audience: 'fixture-audience',
    credential_source: { file: 'matrix-token', format: { type: 'json', subject_token_field_name: 'id_token' } } }),
    'work/matrix-token': json({ id_token: plant.value }, plant) } }),
  googleHeader: (plant) => jsonFile(adc, { type: 'external_account', audience: 'fixture-audience',
    credential_source: { url: 'http://127.0.0.1:1/token', headers: { [plant.header]: plant.value } } }, plant),
  googlePrivateKeyFile: ({ value }) => ({ files: {
    [ `${gcloud}/certificate_config.json` ]: JSON.stringify({ cert_configs: { workload: { cert_path: 'matrix-certificate', key_path: 'matrix-value' } } }),
    'work/matrix-certificate': CREDENTIAL_FIXTURE_CERTIFICATE, 'work/matrix-value': value }, env: {} }),
  openCodeAuth: (plant) => auth({ key: plant.value }, plant),
  openCodeAuthMetadata: (plant) => auth({ metadata: { [plant.header]: plant.value } }, plant),
  servicePassword: (plant) => jsonFile(service, { password: plant.value }, plant),
  serviceBasic: (plant) => jsonFile(service, { password: plant.value }, plant),
  serviceEnvironment: (plant) => jsonFile(service, { env: { [plant.header]: plant.value } }, plant),
  serviceUnknownField: (plant) => jsonFile(service, { future: { fixture: plant.value } }, plant),
  claudeCredential: (plant) => jsonFile('home/.claude/.credentials.json', { trustedDeviceToken: plant.value }, plant),
  claudeGatewayRefresh: (plant) => jsonFile('home/.claude/.credentials.json', { enterpriseGateway: { idpRefreshToken: plant.value } }, plant),
  claudeDeviceKey: (plant) => jsonFile('home/.claude/.device-keys.json', { fixture: { privateKeyPkcs8B64: plant.value } }, plant),
  claudePrimaryApiKey: (plant) => jsonFile('home/.claude.json', { primaryApiKey: plant.value }, plant),
  claudeMcpHeader: (plant) => jsonFile('home/.claude.json', { mcpServers: { fixture: { headers: { [plant.header]: plant.value } } } }, plant),
  claudeMcpEnvironment: (plant) => jsonFile('home/.claude.json', { mcpServers: { fixture: { env: { [plant.header]: plant.value } } } }, plant),
  claudeSettingsEnvironment: (plant) => librarySettings({ [plant.header]: plant.value }, plant),
  servicePtyTicket: (plant) => jsonFile(`${state}/service.json.pty-handoff`, { handoff: { ticket: plant.value } }, plant),
  tunnelCredential: ({ value }) => file('home/.local/share/opentunnel/fixture/token', value),
  ptyDaemonToken: (plant) => jsonFile(`${state}/pty/fixture/service.json`, { token: plant.value }, plant),
  machineIdentity: ({ value }) => file(`${state}/machine/home-key`, value.padEnd(32, '-').slice(0, 32)),
  clusterToken: ({ value }) => ({ host: { '/var/run/secrets/kubernetes.io/serviceaccount/token': value } }),
} satisfies Record<Source, (plant: CredentialPlant) => CredentialFixture>;

export function credentialPlant(value: string, header: string, mixed: boolean, spelling: 'decoded' | 'json' | 'percent' | 'ini') {
  const index = value.indexOf('e');
  const escapeIndex = index >= 0 ? index : 0;
  const letter = (value.charCodeAt(escapeIndex)).toString(16);
  const json = spelling === 'json'
    ? encoded(value.slice(0, escapeIndex)) + `\\u${letter.padStart(4, '0')}` + encoded(value.slice(escapeIndex + 1))
    : encoded(value);
  const percent = [...value].map((character, at) => (spelling === 'percent' && at === escapeIndex ? `%${letter}` : encodeURIComponent(character))).join('');
  return { value, header, mixed, spelling, json, percent, ini: spelling === 'ini' ? value.replaceAll(';', '\\;') : '' };
}
