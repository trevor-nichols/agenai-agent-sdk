// ------------------------------------------------------------------------------------------------
//                ambientLogin.test.ts - Claude Code's own sign-in stores, learned by credential field, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// Each case writes a store into a throwaway home and runs a turn whose text echoes it (tests/support/
// ambientTurns.ts): the secure storage's `.credentials.json`, the device-key file and a host's credentials
// file have their credential fields replaced, while their configuration (an MCP server named `supabase`,
// its URL, client ids, scopes, tiers, account ids, an organization's gateway) stays ordinary text; a field
// Claude's writers never produce makes protection partial. Fake values only; the device key is generated for the test.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';

const ACCOUNT = '00000000-0000-4000-8000-000000000001';
const MCP = { serverName: 'supabase', serverUrl: 'https://mcp.supabase.com/mcp', clientId: 'fake-mcp-client-0001', scope: 'projects:read organizations:read',
  issuer: 'https://api.supabase.com', redirectUri: 'http://localhost:51234/callback' };
const SECRETS = {
  access: 'test-value-0000-claude-ai-access', refresh: 'test-value-0000-claude-ai-refresh', mcpAccess: 'test-value-0000-mcp-access',
  mcpRefresh: 'test-value-0000-mcp-refresh', mcpSecret: 'test-value-0000-mcp-client-secret', configSecret: 'test-value-0000-config-secret',
  idToken: 'test-value-0000-xaa-id-token', idpSecret: 'test-value-0000-xaa-client-secret', plugin: 'test-value-0000-plugin-option',
  device: 'test-value-0000-trusted-device', sessions: 'test-value-0000-sessions-access', design: 'test-value-0000-design-refresh',
  jwt: 'test-value-0000-gateway-jwt', idpRefresh: 'test-value-0000-gateway-idp-refresh', cacheKey: 'test-value-0000-discovery-cache-key',
  legacyKey: 'test-value-0000-legacy-device-key', hybridAccess: 'test-value-0000-organization-access',
  hybridRefresh: 'test-value-0000-organization-refresh', hybridJwt: 'test-value-0000-organization-gateway-jwt',
  hybridIdpRefresh: 'test-value-0000-organization-idp-refresh', bearer: 'test-value-0000-grant-bearer', grantRefresh: 'test-value-0000-grant-refresh',
};
const ORGANIZATION = '00000000-0000-4000-8000-000000000002';
const GATEWAY = 'https://hybrid-gateway.example.invalid';
const STORAGE = {
  claudeAiOauth: { accessToken: SECRETS.access, refreshToken: SECRETS.refresh, expiresAt: 4102444800000, scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', clientId: 'fake-claude-client-0001', accountUuid: ACCOUNT },
  mcpOAuth: { 'supabase|0123456789abcdef': { ...MCP, accessToken: SECRETS.mcpAccess, refreshToken: SECRETS.mcpRefresh, clientSecret: SECRETS.mcpSecret,
    expiresAt: 4102444800000, discoveryState: { authorizationServerUrl: 'https://api.supabase.com', oauthMetadataFound: true } } },
  mcpOAuthClientConfig: { 'linear|0123456789abcdef': { clientSecret: SECRETS.configSecret } },
  mcpXaaIdp: { 'https://idp.example.invalid': { idToken: SECRETS.idToken, expiresAt: 4102444800000 } },
  mcpXaaIdpConfig: { 'https://idp.example.invalid': { clientSecret: SECRETS.idpSecret } },
  pluginSecrets: { 'deploy@fake-market': { apiToken: SECRETS.plugin } },
  trustedDeviceToken: SECRETS.device,
  trustedDeviceEnrolledAfterRefusalAtMs: 1700000000000,
  cloudSessionsOauth: { accessToken: SECRETS.sessions, scopes: ['user:sessions:claude_code'], standalone: true, accountEmail: 'fake@example.invalid' },
  designOauth: { refreshToken: SECRETS.design, clientId: 'fake-design-client-0001' },
  enterpriseGateway: { url: 'https://gateway.example.invalid', jwt: SECRETS.jwt, idpRefreshToken: SECRETS.idpRefresh, expiresAt: 4102444800000,
    tokenEndpoint: 'https://gateway.example.invalid/oauth/token', email: 'fake@example.invalid', vouchedAtLogin: true },
  gatewayTrust: { 'gateway.example.invalid': 'fake-pin-0000-gateway-cert' },
  gatewayAllowlistEntries: { 'gateway.example.invalid': 'fake-allow-0000-gateway-entry' },
  mcpDiscoveryCacheKey: SECRETS.cacheKey,
  coworkRemoteDevice: { [ACCOUNT]: { privateKeyPkcs8B64: SECRETS.legacyKey, rowPk: 'fake-row-0001' } },
  hybridOauth: { accessToken: SECRETS.hybridAccess, refreshToken: SECRETS.hybridRefresh, expiresAt: 4102444800000, scopes: ['user:profile'],
    clientId: 'fake-claude-client-0001', oauthEnvironment: 'production', organizationUuid: ORGANIZATION, accountUuid: ACCOUNT, emailAddress: 'fake@example.invalid' },
  hybridGatewayAuth: { url: GATEWAY, organizationUuid: ORGANIZATION, jwt: SECRETS.hybridJwt, idpRefreshToken: SECRETS.hybridIdpRefresh, expiresAt: 4102444800000,
    email: 'fake@example.invalid' },
  hybridGatewayIdp: { binding: { organizationUuid: ORGANIZATION, gatewayUrl: GATEWAY, issuer: 'https://idp.example.invalid', clientId: 'fake-idp-client-0001',
    resource: 'api://fake-gateway', scopes: 'openid email', bearerTokenType: 'id_token' }, accountUuid: ACCOUNT, tokenEndpoint: 'https://idp.example.invalid/token',
  bearer: SECRETS.bearer, bearerExpiresAt: 4102444800000, receivedAt: 1700000000000, signedInAt: 1700000000000, settingsFetchedAt: 1700000000000,
  refreshToken: SECRETS.grantRefresh, grantedScopes: ['openid', 'email'], signedInAs: 'fake@example.invalid' },
};
const CONFIGURATION = `Run \`npx supabase db push\` on ${MCP.serverUrl} as ${MCP.clientId} (${MCP.scope}, ${MCP.issuer}, ${MCP.redirectUri}); `
  + `tier default_claude_max_20x, plan max, account ${ACCOUNT}, client fake-claude-client-0001, pin fake-pin-0000-gateway-cert, `
  + `allowed fake-allow-0000-gateway-entry, row fake-row-0001, organization ${ORGANIZATION} through ${GATEWAY} as fake-idp-client-0001 for api://fake-gateway.`;

test('the secure storage\'s tokens, client secrets, keys and plugin secrets are replaced; its MCP server names, URLs, client ids, scopes and tiers stay', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/.credentials.json': STORAGE });
  const values = Object.values(SECRETS);
  const run = await ambientTurn(t, `${CONFIGURATION} Tokens: ${values.join(' ')} end`, home, {});
  assert.ok(run.text.includes(`${CONFIGURATION} Tokens: ${values.map(() => PLACEHOLDER).join(' ')} end`), run.text.slice(run.text.indexOf('Run'), run.text.indexOf('Run') + 900));
  assert.equal(run.untraced, 0, 'every field Claude writes is classified');
});

test('the secure storage is read where Claude keeps it: CLAUDE_SECURESTORAGE_CONFIG_DIR, a blank one meaning ~/.claude, else CLAUDE_CONFIG_DIR', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const token = (place: string) => `test-value-0000-${place}-storage`;
  await writeFiles(home, { 'secure/.credentials.json': { trustedDeviceToken: token('named') }, '.claude/.credentials.json': { trustedDeviceToken: token('home') },
    'config/.credentials.json': { trustedDeviceToken: token('config') } });
  const named = await ambientTurn(t, `named ${token('named')} config ${token('config')}`, home, { CLAUDE_SECURESTORAGE_CONFIG_DIR: join(home, 'secure'), CLAUDE_CONFIG_DIR: join(home, 'config') });
  assert.ok(named.text.includes(`named ${PLACEHOLDER} config ${token('config')}`), 'the named directory, not the configuration one');
  const blank = await ambientTurn(t, `home ${token('home')} config ${token('config')}`, home, { CLAUDE_SECURESTORAGE_CONFIG_DIR: '', CLAUDE_CONFIG_DIR: join(home, 'config') });
  assert.ok(blank.text.includes(`home ${PLACEHOLDER} config ${token('config')}`), 'a blank one is ~/.claude');
  const config = await ambientTurn(t, `config ${token('config')}`, home, { CLAUDE_CONFIG_DIR: join(home, 'config') });
  assert.ok(config.text.includes(`config ${PLACEHOLDER}`));
});

test('a field the classification lacks is protected at the floor until classified, nested in discoveryState too, and makes protection partial', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const future = 'test-value-0000-future-token';
  const verifier = 'test-value-0000-code-verifier';
  await writeFiles(home, { '.claude/.credentials.json': { claudeAiOauth: { accessToken: SECRETS.access, futureToken: future, tag: 'short' },
    mcpOAuth: { 'supabase|0123456789abcdef': { ...MCP, discoveryState: { authorizationServerUrl: 'https://api.supabase.com', codeVerifier: verifier } } } } });
  const run = await ambientTurn(t, `token ${SECRETS.access} future ${future} verifier ${verifier} tag short server ${MCP.serverUrl} at https://api.supabase.com`,
    home, {});
  assert.ok(run.text.includes(`token ${PLACEHOLDER} future ${PLACEHOLDER} verifier ${PLACEHOLDER} tag short server ${MCP.serverUrl} at https://api.supabase.com`),
    run.text.slice(run.text.indexOf('token '), run.text.indexOf('token ') + 300));
  assert.equal(run.untraced, 1, 'an unclassified field makes protection partial');
  assert.equal(run.protection, 'incomplete');
});

test('a configuration field holding more than its values (a gateway pin\'s entry an object) is protected at the floor, and makes protection partial', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const session = 'test-value-0000-gateway-session';
  await writeFiles(home, { '.claude/.credentials.json': { gatewayTrust: { 'gateway.example.invalid': { pin: 'fake-pin-0000-nested', sessionToken: session } },
    scopes: [{ grant: 'test-value-0000-nested-scope' }] } });
  const run = await ambientTurn(t, `session ${session} pin fake-pin-0000-nested scope test-value-0000-nested-scope host gateway.example.invalid`, home, {});
  assert.ok(run.text.includes(`session ${PLACEHOLDER} pin ${PLACEHOLDER} scope ${PLACEHOLDER} host gateway.example.invalid`),
    run.text.slice(run.text.indexOf('session '), run.text.indexOf('session ') + 200));
  assert.equal(run.untraced, 1, 'a shape the classification lacks makes protection partial');
  assert.equal(run.protection, 'incomplete');
});

test('the legacy slackTag section Claude still reads is learned: its session and binding are replaced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const session = 'test-value-0000-slack-session';
  await writeFiles(home, { '.claude/.credentials.json': { claudeAiOauth: { accessToken: SECRETS.access },
    slackTag: { session, lastBinding: { team: 'fake-binding-0001-team' } } } });
  const run = await ambientTurn(t, `token ${SECRETS.access} session ${session} binding fake-binding-0001-team`, home, {});
  assert.ok(run.text.includes(`token ${PLACEHOLDER} session ${PLACEHOLDER} binding ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('token '), run.text.indexOf('token ') + 200));
  assert.equal(run.untraced, 0, 'slackTag is classified');
});

test('the device-key file\'s private key is replaced, as stored and as PEM (PKCS#8, and SEC1 as `openssl ec` prints it); its account ids and row stay', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  const stored = key.export({ type: 'pkcs8', format: 'der' }).toString('base64');
  const pem = key.export({ type: 'pkcs8', format: 'pem' }).toString().trim();
  const sec1 = key.export({ type: 'sec1', format: 'pem' }).toString().trim();
  await writeFiles(home, { '.claude/.device-keys.json': { keys: { [ACCOUNT]: { privateKeyPkcs8B64: stored, rowPk: 'fake-row-0000-device' } } } });
  const run = await ambientTurn(t, `key ${stored} pem ${pem} sec1 ${sec1} account ${ACCOUNT} row fake-row-0000-device`, home, {});
  assert.ok(run.text.includes(`key ${PLACEHOLDER} pem ${PLACEHOLDER} sec1 ${PLACEHOLDER} account ${ACCOUNT} row fake-row-0000-device`),
    run.text.slice(run.text.indexOf('key '), run.text.indexOf('key ') + 300));
  assert.equal(run.untraced, 0);
});

test('a host\'s credentials file is learned as the launch environment is, its configuration ordinary, and is partial while the host may refresh it', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [bearer, password] = ['test-value-0000-host-bearer', 'test-value-0000-host-proxy-password'];
  await writeFiles(home, { 'host/creds.json': { env: { ANTHROPIC_AUTH_TOKEN: bearer, ANTHROPIC_BASE_URL: `https://fake-user:${password}@gateway.example.invalid/v1`,
    CLAUDE_CODE_SKIP_VERTEX_AUTH: '1' }, expiresAt: null, pid: 4242, procStart: 1700000000000 } });
  const env = { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_HOST_CREDS_FILE: join(home, 'host', 'creds.json') };
  const run = await ambientTurn(t, `bearer ${bearer} password ${password} user fake-user host gateway.example.invalid pid 4242 at 1700000000000`, home, env);
  assert.ok(run.text.includes(`bearer ${PLACEHOLDER} password ${PLACEHOLDER} user fake-user host gateway.example.invalid pid 4242 at 1700000000000`),
    run.text.slice(run.text.indexOf('bearer'), run.text.indexOf('bearer') + 200));
  assert.equal(run.untraced, 1, 'the host may rewrite the file mid-turn');
  const unmanaged = await ambientTurn(t, 'nothing secret', home, { CLAUDE_CODE_HOST_CREDS_FILE: env.CLAUDE_CODE_HOST_CREDS_FILE });
  assert.equal(unmanaged.untraced, 0, 'Claude reads the file only when the host manages its provider');
});
