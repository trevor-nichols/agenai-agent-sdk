// ------------------------------------------------------------------------------------------------
//                claudeStores.test.ts - Claude Code's credential stores by their writers' fields, and OpenCode's legacy api metadata (reviews 22 and 23, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });

async function guarded(files: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {}) {
  const scene = openCodeConfigurationScene({ files, report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true',
    GOOGLE_APPLICATION_CREDENTIALS: '', ...env } });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}

// Shapes from Claude Code 2.1.325's own writers to its plaintext store (`.credentials.json`), review 22's reproduction.
const CREDENTIALS = {
  claudeAiOauth: { accessToken: 'test-value-0000-claude-oauth-access', refreshToken: 'test-value-0000-claude-oauth-refresh', expiresAt: 1 },
  cloudSessionsOauth: { accessToken: 'test-value-0000-cloud-sessions-access', refreshToken: 'test-value-0000-cloud-sessions-refresh',
    organizationUuid: 'org-0000', standalone: true },
  trustedDeviceToken: 'test-value-0000-trusted-device-token',
  mcpXaaIdp: { 'https://idp.corp.example': { idToken: 'test-value-0000-xaa-idp-id-token', expiresAt: 1 } },
  mcpXaaIdpConfig: { 'https://idp.corp.example': { clientSecret: 'test-value-0000-xaa-idp-client-secret' } },
  pluginSecrets: { 'corp-plugin/corp': { apiToken: 'test-value-0000-plugin-api-token', workspace: 'test-value-0000-plugin-sensitive-option' } },
};

for (const [label, value] of [
  ['claudeAiOauth access (control)', 'test-value-0000-claude-oauth-access'],
  ['cloudSessionsOauth access', 'test-value-0000-cloud-sessions-access'],
  ['cloudSessionsOauth refresh', 'test-value-0000-cloud-sessions-refresh'],
  ['trustedDeviceToken', 'test-value-0000-trusted-device-token'],
  ['mcpXaaIdp idToken', 'test-value-0000-xaa-idp-id-token'],
  ['mcpXaaIdpConfig clientSecret', 'test-value-0000-xaa-idp-client-secret'],
  ['pluginSecrets apiToken', 'test-value-0000-plugin-api-token'],
  ['pluginSecrets sensitive option without a credential term', 'test-value-0000-plugin-sensitive-option'],
] as const) {
  test(`review 22 P1-a: Claude Code's .credentials.json ${label} is protected`, async () => {
    assert.equal(hidden(await guarded({ 'home/.claude/.credentials.json': JSON.stringify(CREDENTIALS) }), value), true, label);
  });
}

test('review 22 P1-a: printing Claude Code\'s .credentials.json shows none of its stored tokens', async () => {
  const file = JSON.stringify(CREDENTIALS, null, 2);
  const guard = await guarded({ 'home/.claude/.credentials.json': file });
  const printed = guard.redact(`$ cat ~/.claude/.credentials.json\n${file}\n`);
  assert.deepEqual(printed.match(/test-value-0000-[a-z-]+/gu) ?? [], [], printed);
});

test('review 23 P1: Claude Code\'s device keys (.device-keys.json, in its configuration directory and in ~/.claude, as 2.1.325\'s own '
  + 'credential-file list names it): each device\'s private key is learned, as written too; its public key and row id stay ordinary', async () => {
  const keys = JSON.stringify({ version: 1, devices: { 'dev-0000': { privateKeyPkcs8B64: 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgtest+value/0000==',
    publicKeyB64: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest-value-0000-public', rowPk: 'device-row-0000-0000' } } });
  for (const [path, env] of [['home/.claude/.device-keys.json', {}], ['proj/claude-config/.device-keys.json', { CLAUDE_CONFIG_DIR: 'claude-config' }],
    ['home/.claude/.device-keys.json', { CLAUDE_CONFIG_DIR: 'claude-config' }]] as const) {
    const guard = await guarded({ [path]: keys }, env);
    assert.equal(hidden(guard, 'MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgtest+value/0000=='), true, path);
    const printed = guard.redact(keys);
    assert.equal(printed.includes('test+value/0000'), false, `${path} as written`);
    assert.ok(printed.includes('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtest-value-0000-public') && printed.includes('device-row-0000-0000'), printed);
  }
});

test('review 23 P1: a device\'s key is learned with its decoded forms (its PKCS#8 and SEC1 PEM), in the device-key file and in the '
  + 'credential store\'s legacy coworkRemoteDevice entry', async () => {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const stored = key.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const forms = [String(key.export({ type: 'pkcs8', format: 'pem' })).trim(), String(key.export({ type: 'sec1', format: 'pem' })).trim()];
  const device = { 'device-0000': { privateKeyPkcs8B64: stored, rowPk: 'device-row-0000-0000' } };
  const stores: Readonly<Record<string, string>>[] = [{ 'home/.claude/.device-keys.json': JSON.stringify({ keys: device }) },
    { 'home/.claude/.credentials.json': JSON.stringify({ coworkRemoteDevice: device }) }];
  for (const files of stores) {
    const guard = await guarded(files);
    for (const value of [stored, ...forms]) assert.equal(hidden(guard, value), true, `${Object.keys(files)[0]} ${value.slice(0, 30)}`);
    assert.equal(guard.redact('device-row-0000-0000'), 'device-row-0000-0000');
  }
});

test('review 23 P1: every credential section Claude Code 2.1.325\'s writers give the store is learned by its fields, their configuration '
  + 'ordinary; a section a newer writer adds fails closed but for what configuration\'s names hold', async () => {
  const guard = await guarded({ 'home/.claude/.credentials.json': JSON.stringify({
    enterpriseGateway: { url: 'https://gateway.corp.example', jwt: 'test-value-0000-gateway-jwt', idpRefreshToken: 'test-value-0000-gateway-idp-refresh',
      expiresAt: 1, tokenEndpoint: 'https://idp.corp.example/oauth/token', email: 'dev@corp.example', vouchedAtLogin: true },
    gatewayAllowlistEntries: { 'gateway.corp.example': 'gateway.corp.example:443' },
    gatewayTrust: { 'gateway.corp.example': '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08' },
    designOauth: { accessToken: 'test-value-0000-design-access', refreshToken: 'test-value-0000-design-refresh', expiresAt: 1, scopes: ['user:design'],
      clientId: 'design-client-0000' },
    cloudSessionsOauth: { accessToken: 'test-value-0000-cloud-access', organizationName: 'Corp Engineering', accountEmail: 'dev@corp.example' },
    mcpDiscoveryCacheKey: 'dGVzdC12YWx1ZS0wMDAwLWRpc2NvdmVyeS1jYWNoZS1rZXk=',
    futureOauth: { accessToken: 'test-value-0000-future-access', serverUrl: 'https://future.corp.example', scopes: ['future:read'] },
  }) });
  for (const value of ['test-value-0000-gateway-jwt', 'test-value-0000-gateway-idp-refresh', 'test-value-0000-design-access', 'test-value-0000-design-refresh',
    'test-value-0000-cloud-access', 'dGVzdC12YWx1ZS0wMDAwLWRpc2NvdmVyeS1jYWNoZS1rZXk=', 'test-value-0000-future-access', 'future:read']) {
    assert.equal(hidden(guard, value), true, value);
  }
  const ordinary = 'https://gateway.corp.example https://idp.corp.example/oauth/token dev@corp.example gateway.corp.example:443 '
    + '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08 user:design design-client-0000 Corp Engineering https://future.corp.example';
  assert.equal(guard.redact(ordinary), ordinary);
});

test('review 23 P1: Claude Code\'s host credentials (CLAUDE_CODE_HOST_CREDS_FILE, its `{ env, expiresAt, pid, procStart }` hand-off) give '
  + 'their bearer, as Claude Code picks it, and their env read as the launch environment is; the gateway\'s URL stays ordinary', async () => {
  const file = JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'test-value-0000-host-creds-bearer', ANTHROPIC_BASE_URL: 'https://gateway.corp.example',
    CORP_GATEWAY_HANDLE: 'test-value-0000-host-custom-bearer', HTTPS_PROXY: 'http://dev:test-value-0000-host-proxy-pw@proxy.corp.example:3128' },
    expiresAt: null, pid: 4242, procStart: 1 });
  for (const custom of [false, true]) {
    const guard = await guarded({ 'proj/host-creds.json': file }, { CLAUDE_CODE_HOST_CREDS_FILE: 'host-creds.json',
      ...(custom ? { CLAUDE_CODE_HOST_AUTH_ENV_VAR: 'CORP_GATEWAY_HANDLE' } : {}) });
    assert.equal(guard.redact('Authorization: Bearer test-value-0000-host-creds-bearer'), 'Authorization: Bearer [REDACTED]');
    assert.equal(hidden(guard, 'test-value-0000-host-proxy-pw'), true, 'the proxy password, as the launch environment is read');
    assert.equal(hidden(guard, 'test-value-0000-host-custom-bearer'), custom, 'the bearer CLAUDE_CODE_HOST_AUTH_ENV_VAR names');
    assert.equal(guard.redact('https://gateway.corp.example pid 4242'), 'https://gateway.corp.example pid 4242');
  }
});

test('review 22 P2: OpenCode 2.2.5 imports a legacy api entry\'s metadata; a credential it holds is protected like saved accounts\' metadata', async () => {
  const guard = await guarded({ 'home/.local/share/opencode/auth.json': JSON.stringify({
    corp: { type: 'api', key: 'test-value-0000-legacy-api-key', metadata: { gatewayToken: 'test-value-0000-legacy-metadata-token', region: 'us-east-1-long' } } }) });
  assert.equal(hidden(guard, 'test-value-0000-legacy-api-key'), true, 'key');
  assert.equal(hidden(guard, 'test-value-0000-legacy-metadata-token'), true, 'metadata gatewayToken');
  assert.equal(guard.redact('us-east-1-long'), 'us-east-1-long');
});
