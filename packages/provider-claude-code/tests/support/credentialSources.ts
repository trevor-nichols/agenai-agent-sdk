import { createHash } from 'node:crypto';
import { join } from 'node:path';

import type { TestCredentialSource } from './credentialSourceContract.js';
import { ambientKeys, customHeaders, documentedKeys, otlpHeaders, secureFields, urlVariables } from './credentialSourceContract.js';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';

export type CredentialMatrixField = {
  readonly key: string;
  readonly value: string;
  readonly submitted: string;
  readonly json: string;
  readonly percent: string;
  readonly encodedJson?: string;
  readonly url?: string;
  readonly form: 'decoded' | 'configuration-json' | 'percent';
};
export type CredentialMatrixScenario = {
  readonly env?: Record<string, string>;
  readonly settings?: Record<string, string>;
  readonly skipSettingsReport?: boolean;
  readonly effective?: Record<string, unknown>;
  readonly options?: Partial<ClaudeCodeProviderOptions>;
  readonly servers?: readonly unknown[];
  readonly homeFiles?: Record<string, unknown>;
  readonly projectFiles?: Record<string, unknown>;
  readonly remoteTokenFile?: string;
};

export const googleFixtureCertificate = `-----BEGIN CERTIFICATE-----
MIIBLjCB4aADAgECAgEBMAUGAytlcDAiMSAwHgYDVQQDDBdnYXRld2F5LmZpeHR1
cmUuaW52YWxpZDAgFw0wMDAxMDEwMDAwMDBaGA8yMTAwMDEwMTAwMDAwMFowIjEg
MB4GA1UEAwwXZ2F0ZXdheS5maXh0dXJlLmludmFsaWQwKjAFBgMrZXADIQC3tnee
awtF9ZxiOG0sIGJW5KdM9TxryJQGikXDd1ZdVKM6MDgwIgYDVR0RBBswGYIXZ2F0
ZXdheS5maXh0dXJlLmludmFsaWQwEgYDVR0TAQH/BAgwBgEB/wIBADAFBgMrZXAD
QQBH5NY8OVwL7kkYy5pUFn8ViKF9dICy0nAcbDJAzGkyYcdpam7X1ESSDOMJF93W
cpFQOvrT9nXLZPkCItMBuOgI
-----END CERTIFICATE-----
`;

const loopback = 'http://127.0.0.1:9';
const includes = (list: readonly string[], value: string) => list.includes(value);
const envValue = (key: string, value: string): CredentialMatrixScenario => ({ env: { [key]: value } });
const homeJson = (path: string, store: unknown, { value, json, percent, encodedJson }: CredentialMatrixField): CredentialMatrixScenario => {
  // Encode the scalar that is actually written, including JSON around percent-encoded URL or OTLP fields.
  const literal = JSON.stringify(store).replaceAll(JSON.stringify(value).slice(1, -1), () => json);
  return { homeFiles: { [path]: encodedJson && percent !== value ? literal.replaceAll(percent, () => encodedJson) : literal } };
};
const homeText = (path: string, text: string, envKey?: string) => (home: string): CredentialMatrixScenario => ({
  ...(envKey ? envValue(envKey, join(home, path)) : {}), homeFiles: { [path]: text },
});
const passwordUrl = (encoded: string) => loopback.replace('//', `//matrix-user:${encoded}@`);
const definition = (entry: Record<string, unknown>) => ({ type: 'http', url: loopback, ...entry });
const serverReport = (config: unknown, name = 'matrix', source = 'project') => ({ name, scope: source === 'dynamic' || source === 'plugin' ? 'dynamic' : 'project', source, status: 'failed', config });

/** Every table row which accepts arbitrary values, installed at its native entry point. */
export function credentialMatrixFixture(source: TestCredentialSource, field: CredentialMatrixField, home: string): CredentialMatrixScenario | undefined {
  const { key, value, submitted, percent, form } = field;
  const externalAccount = { type: 'external_account', audience: '//iam.googleapis.com/test-matrix-project' };
  const url = field.url ?? passwordUrl(percent);
  const useEnv: Record<string, string> = submitted === value ? {} : { MATRIX_AUTH_TOKEN: value };
  if (includes(documentedKeys, source) || includes(ambientKeys, source)) return envValue(source, value);
  if (includes(urlVariables, source)) return envValue(source, url);
  if (includes(customHeaders, source) || includes(otlpHeaders, source)) {
    const map = includes(customHeaders, source) ? `${key}: ${value}` : `${key}=${percent}`;
    if (form !== 'configuration-json') return envValue(source, map);
    const settings = { [source]: map };
    return { settings, ...homeJson('.claude/settings.json', { env: settings }, field) };
  }
  const storage = source.startsWith('claude.secureStorage.') ? source.slice('claude.secureStorage.'.length) : '';
  if (includes(secureFields, source)) return homeJson('.claude/.credentials.json', { [storage]: value }, field);
  switch (source) {
    case 'option.apiKey': return { options: { credentials: { apiKey: value } } };
    case 'option.extraSecretValues': return { options: { extraSecretValues: [value] } };
    case 'settings.env.url': case 'settings.report.env.url': case 'global.env.url': {
      const settings = { HTTPS_PROXY: url };
      return { ...(source === 'settings.report.env.url' ? { settings } : { skipSettingsReport: true }),
        ...homeJson(source === 'global.env.url' ? '.claude/.claude.json' : '.claude/settings.json', { env: settings }, field) };
    }
    case 'settings.env': case 'settings.report.env': {
      const settings = { [key]: value };
      return { ...(source === 'settings.report.env' ? { settings } : { skipSettingsReport: true }),
        ...homeJson('.claude/settings.json', { env: settings }, field) };
    }
    case 'global.env': return homeJson('.claude/.claude.json', { env: { [key]: value } }, field);
    case 'mcp.header': {
      const config = definition({ headers: { [key]: submitted } });
      const sent = definition({ headers: { [key]: submitted === value ? value : `prefix-${value}-tail` } });
      return { env: useEnv, servers: [serverReport(sent)],
        projectFiles: homeJson('.mcp.json', { mcpServers: { matrix: config } }, field).homeFiles };
    }
    case 'mcp.report.header': return { servers: [serverReport(definition({ headers: { [key]: value } }), 'matrix', 'dynamic')] };
    case 'mcp.connection.header': {
      const ref = '${MATRIX_CONNECTION_TOKEN}';
      const env = { MATRIX_CONNECTION_TOKEN: value, MATRIX_FIRST: ref };
      const config = definition({ headers: { [key]: '${MATRIX_FIRST}' } });
      const sent = definition({ headers: { [key]: ref } });
      return { env, options: { mcpServers: { matrix: config } }, servers: [serverReport(sent, 'matrix', 'dynamic')] };
    }
    case 'mcp.env': {
      const config = { type: 'stdio', command: '/usr/bin/true', env: { [key]: submitted } };
      return { env: useEnv, projectFiles: homeJson('.mcp.json', { mcpServers: { matrix: config } }, field).homeFiles };
    }
    case 'mcp.commandOrArg': return { env: { MATRIX_AUTH_TOKEN: value }, options: { mcpServers: {
      matrix: { type: 'stdio', command: '/usr/bin/true', args: ['prefix-${MATRIX_AUTH_TOKEN}-tail'] },
    } } };
    case 'mcp.pluginOption': {
      const config = definition({ headers: { [key]: 'prefix-${user_config.credential}-tail' } });
      const sent = definition({ headers: { [key]: `prefix-${value}-tail` } });
      return { homeFiles: { '.claude/plugins/cache/test/matrix/1/.claude-plugin/plugin.json': {
        name: 'matrix', userConfig: { credential: { type: 'string', title: 'Fixture', sensitive: true } }, mcpServers: { matrix: config },
      } }, servers: [serverReport(sent, 'plugin:matrix:matrix', 'plugin')] };
    }
    case 'mcp.url': return {
      projectFiles: homeJson('.mcp.json', { mcpServers: { matrix: definition({ url }) } }, field).homeFiles,
    };
    case 'mcp.report.url': return { servers: [serverReport(definition({ url }), 'matrix', 'dynamic')] };
    case 'mcp.query': return { env: { MATRIX_AUTH_TOKEN: value }, options: { mcpServers: {
      matrix: definition({ url: `${loopback}/?access_token=prefix-\${MATRIX_AUTH_TOKEN}-tail` }),
    } } };
    case 'hook.header': case 'hook.url': {
      const input = source === 'hook.url' ? { url } : {
        url: loopback, headers: { [key]: submitted === value ? value : 'prefix-$MATRIX_AUTH_TOKEN-tail' }, allowedEnvVars: ['MATRIX_AUTH_TOKEN'],
      };
      const effective = { hooks: { PostToolUse: [{ hooks: [{ type: 'http', ...input }] }] } };
      return { env: useEnv, effective, ...homeJson('.claude/settings.json', effective, field) };
    }
    case 'lsp.env': case 'lsp.string': case 'monitor.command': {
      const env = source === 'lsp.env' ? useEnv : { MATRIX_AUTH_TOKEN: value };
      const lspServers = { matrix: source === 'lsp.env' ? { command: '/usr/bin/true', env: { [key]: submitted } }
        : { command: '/usr/bin/true', args: ['prefix-${MATRIX_AUTH_TOKEN}-tail'] } };
      const monitors = [{ command: 'prefix-${MATRIX_AUTH_TOKEN}-tail' }];
      return { env, ...homeJson('.claude/plugins/cache/test/matrix/1/.claude-plugin/plugin.json',
        { name: 'matrix', ...(source === 'monitor.command' ? { monitors } : { lspServers }) }, field) };
    }
    case 'google.source.headers': case 'google.source.url': {
      const path = 'adc.json';
      const fieldValue = source === 'google.source.headers' ? { headers: { [key]: value }, url: loopback } : { url };
      return { env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, path) },
        ...homeJson(path, { ...externalAccount, credential_source: fieldValue }, field) };
    }
    case 'global.primaryApiKey': return homeJson('.claude/.claude.json', { primaryApiKey: value }, field);
    case 'claude.login.unclassified': return homeJson('.claude/.credentials.json', { unknownFixtureField: value }, field);
    case 'claude.device.privateKeyPkcs8B64': return homeJson('.claude/.device-keys.json', { keys: { matrix: { privateKeyPkcs8B64: value } } }, field);
    case 'anthropic.access_token': case 'anthropic.refresh_token':
      return homeJson('.config/anthropic/credentials/matrix.json', { [source.split('.')[1]!]: value }, field);
    case 'claude.snapshot.accessToken': case 'claude.snapshot.gatewayToken':
      return { env: { CLAUDE_BG_AUTH_SNAPSHOT_PATH: join(home, 'snapshot.json') },
        ...homeJson('snapshot.json', { [source.split('.').at(-1)!]: value }, field) };
    case 'claude.socket.claimAuth': case 'claude.socket.ptyAuth': case 'claude.socket.rvAuth':
      return { env: { CLAUDE_BG_SOCKET_TOKENS_PATH: join(home, 'socket.json') },
        ...homeJson('socket.json', { [source.split('.').at(-1)!]: value }, field) };
    case 'aws.sso.accessToken': case 'aws.sso.refreshToken': case 'aws.sso.clientSecret':
      return homeJson('.aws/sso/cache/matrix.json', { [source.split('.').at(-1)!]: value }, field);
    case 'aws.login.secretAccessKey': case 'aws.login.sessionToken':
      return homeJson('.aws/login/cache/matrix.json', { accessToken: { [source.split('.').at(-1)!]: value } }, field);
    case 'aws.login.refreshToken': case 'aws.login.dpopKey':
      return homeJson('.aws/login/cache/matrix.json', { [source.split('.').at(-1)!]: value }, field);
    case 'google.clientSecret': case 'google.refreshToken': case 'google.privateKey': {
      const account = source === 'google.privateKey' ? { type: 'service_account', client_email: 'matrix@example.invalid', private_key: value }
        : { type: 'authorized_user', client_id: 'test-matrix-client',
          client_secret: source === 'google.clientSecret' ? value : 'test-matrix-secret',
          refresh_token: source === 'google.refreshToken' ? value : 'test-matrix-refresh' };
      return { env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') }, ...homeJson('adc.json', account, field) };
    }
    case 'google.subjectToken.json': case 'google.subjectToken.text':
    case 'google.cachedResponse.id_token': case 'google.cachedResponse.saml_response': case 'google.cachedResponse.text': {
      const subject = source.startsWith('google.subjectToken');
      const format = source === 'google.subjectToken.json' ? { type: 'json', subject_token_field_name: 'matrix' } : { type: 'text' };
      const credentialSource = subject ? { file: join(home, 'field'), format } : { executable: { command: '/usr/bin/false', output_file: join(home, 'field') } };
      const tokenField = source.endsWith('.saml_response') ? 'saml_response' : 'id_token';
      const tokenType = tokenField === 'saml_response' ? 'saml2' : 'jwt';
      const data = source.endsWith('.text') ? { homeFiles: { field: value } }
        : homeJson('field', subject ? { matrix: value } : {
          version: 1, success: true, token_type: `urn:ietf:params:oauth:token-type:${tokenType}`,
          expiration_time: 4102444800, [tokenField]: value,
        }, field);
      return { env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json'), ...(!subject ? { GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' } : {}) },
        homeFiles: { 'adc.json': { ...externalAccount, credential_source: credentialSource }, ...data.homeFiles } };
    }
    case 'google.certificateKey': return { env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') }, homeFiles: {
      'adc.json': { ...externalAccount, credential_source: { certificate: { certificate_config_location: join(home, 'config.json') } } },
      'config.json': { cert_configs: { workload: { cert_path: join(home, 'fixture.crt'), key_path: join(home, 'field') } } },
      'fixture.crt': googleFixtureCertificate, field: value,
    } };
    case 'anthropic.identityTokenFile': return homeText('field', value, 'ANTHROPIC_IDENTITY_TOKEN_FILE')(home);
    case 'claude.ingressTokenFile': return homeText('field', value, 'CLAUDE_SESSION_INGRESS_TOKEN_FILE')(home);
    case 'claude.runnerKeyFile': return homeText('claude-runner-setup.key', value)(home);
    case 'claude.runnerProof': return envValue('CLAUDE_CODE_SESSION_ACCESS_TOKEN', value);
    case 'aws.profile.aws_secret_access_key': case 'aws.profile.aws_session_token':
      return homeText('.aws/credentials', `[matrix]\n${source.split('.').at(-1)!} = ${value}\n`)(home);
    case 'aws.containerAuthorizationTokenFile': return homeText('field', value, 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE')(home);
    case 'aws.webIdentityTokenFile': return homeText('field', value, 'AWS_WEB_IDENTITY_TOKEN_FILE')(home);
    case 'azure.federatedTokenFile': return homeText('field', value, 'AZURE_FEDERATED_TOKEN_FILE')(home);
    case 'azure.certificateKey': return homeText('field', value, 'AZURE_CLIENT_CERTIFICATE_PATH')(home);
    case 'otel.clientKey': return homeText('field', value, 'OTEL_EXPORTER_OTLP_CLIENT_KEY')(home);
    case 'claude.mtlsKey': return homeText('field', pem(value), 'CLAUDE_CODE_CLIENT_KEY')(home);
    case 'claude.remoteTokenFile': return { remoteTokenFile: 'remote-token', homeFiles: { 'remote-token': value } };
    case 'key.unlocked': return undefined;
    default: throw new Error(`Missing public credential fixture for ${source}`);
  }
}

export const runnerProof = (value: string) => `ccr-model-v1-${createHash('sha256').update(`ccr-model-v1:${value}`).digest('hex')}`;
export const pem = (value: string) => `-----BEGIN PRIVATE KEY-----\n${value}\n-----END PRIVATE KEY-----`;
