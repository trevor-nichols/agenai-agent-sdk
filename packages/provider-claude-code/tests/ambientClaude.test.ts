// ------------------------------------------------------------------------------------------------
//                ambientClaude.test.ts - The Anthropic profile store and Claude Code's own credential files, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// Each case writes the files into a throwaway home and runs a turn whose text echoes their values
// (tests/support/ambientTurns.ts): every profile's credentials and identity token, and Claude's own
// session token files, the proof each session token makes and the self-hosted runner's keys, are
// replaced at the 8-character floor, whichever Claude would use (D59); a federation's minted bearer,
// a credential descriptor and a key the provider cannot read are reported untraced. Fake values only.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { claudeCodeOwnCredentials } from '../src/node/ambientClaude.js';
import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';

test('every Anthropic profile\'s credentials are replaced, the active one and the rest, at the floor; a refreshing profile is partial', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [access, refresh, other] = ['test-value-0000-ant-profile-access', 'test-value-0000-ant-profile-refresh', 'test-value-0000-ant-work-access'];
  await writeFiles(home, {
    '.config/anthropic/active_config': 'default\n',
    '.config/anthropic/configs/default.json': { authentication: { type: 'user_oauth', client_id: 'fake-client-0001' } },
    '.config/anthropic/credentials/default.json': { type: 'oauth_token', access_token: access, refresh_token: refresh, account_email: 'fake@example.invalid' },
    '.config/anthropic/configs/work.json': { authentication: { type: 'user_oauth', client_id: 'fake-client-0002', credentials_path: 'elsewhere/work.json' } },
    '.config/anthropic/elsewhere/work.json': { access_token: other },
    '.config/anthropic/credentials/short.json': { access_token: 'test' },
  });
  const run = await ambientTurn(t, `API said: invalid bearer Bearer ${access} (401), refresh ${refresh}, work ${other}, a test run`, home, {});
  assert.ok(run.text.includes(`invalid bearer Bearer ${PLACEHOLDER} (401), refresh ${PLACEHOLDER}, work ${PLACEHOLDER}, a test run`),
    run.text.slice(run.text.indexOf('API said'), run.text.indexOf('API said') + 200));
  assert.equal(run.untraced, 1, 'Claude refreshes a user_oauth profile mid-session: partial on the first-party route');
  const bedrock = await ambientTurn(t, 'nothing secret', home, { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_EC2_METADATA_DISABLED: 'true' });
  assert.equal(bedrock.untraced, 0, 'no profile is refreshed on a route that does not use the store');
  const moved = await temporaryDirectory(t);
  await writeFiles(moved, { 'store/credentials/default.json': { access_token: access } });
  const named = await ambientTurn(t, `bearer ${access}`, moved, { ANTHROPIC_CONFIG_DIR: join(moved, 'store') });
  assert.ok(named.text.includes(`bearer ${PLACEHOLDER}`), 'ANTHROPIC_CONFIG_DIR names the store');
});

test('a federation\'s identity token is replaced, in a profile or a variable, and the bearer the exchange mints is untraced', { timeout: 60_000 }, async (t) => {
  const jwt = 'test-value-0000-fake-identity-jwt';
  const profile = await temporaryDirectory(t);
  await writeFiles(profile, {
    'tokens/identity.jwt': `${jwt}\n`,
    '.config/anthropic/configs/default.json': { organization_id: 'fake-org-0001',
      authentication: { type: 'oidc_federation', federation_rule_id: 'fake-rule-0001', identity_token: { source: 'file', path: join(profile, 'tokens', 'identity.jwt') } } },
  });
  const fromProfile = await ambientTurn(t, `assertion ${jwt}`, profile, {});
  assert.ok(fromProfile.text.includes(`assertion ${PLACEHOLDER}`));
  assert.equal(fromProfile.untraced, 1, 'the minted bearer');
  assert.equal(fromProfile.protection, 'incomplete');
  const variables = await temporaryDirectory(t);
  await writeFiles(variables, { 'identity.jwt': jwt });
  const fromVariables = await ambientTurn(t, `assertion ${jwt}`, variables, { ANTHROPIC_IDENTITY_TOKEN_FILE: join(variables, 'identity.jwt'),
    ANTHROPIC_FEDERATION_RULE_ID: 'fake-rule-0002', ANTHROPIC_ORGANIZATION_ID: 'fake-org-0002' });
  assert.ok(fromVariables.text.includes(`assertion ${PLACEHOLDER}`));
  assert.equal(fromVariables.untraced, 1);
});

test('Claude\'s own session token files are replaced; a credential descriptor it inherits is untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [ingress, snapshot, gateway, claim, pty, rendezvous] = ['test-value-0000-session-ingress', 'test-value-0000-bg-snapshot-access',
    'test-value-0000-bg-gateway-token', 'test-value-0000-bg-claim-auth', 'test-value-0000-bg-pty-auth', 'test-value-0000-bg-rv-auth'];
  await writeFiles(home, { 'ingress': `${ingress}\n`, 'snapshot.json': { accessToken: snapshot, gatewayToken: gateway, scopes: ['user:inference'] },
    'tokens.json': { claimAuth: claim, ptyAuth: pty, rvAuth: rendezvous } });
  const env = { CLAUDE_SESSION_INGRESS_TOKEN_FILE: join(home, 'ingress'), CLAUDE_BG_AUTH_SNAPSHOT_PATH: join(home, 'snapshot.json'),
    CLAUDE_BG_SOCKET_TOKENS_PATH: join(home, 'tokens.json') };
  const values = [ingress, snapshot, gateway, claim, pty, rendezvous];
  const run = await ambientTurn(t, `tokens ${values.join(' ')} scope user:inference`, home, env);
  assert.ok(run.text.includes(`tokens ${values.map(() => PLACEHOLDER).join(' ')} scope user:inference`));
  assert.equal(run.untraced, 0);
  const descriptor = await ambientTurn(t, 'nothing secret', await temporaryDirectory(t), { CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: '3' });
  assert.equal(descriptor.untraced, 1, 'the provider cannot read a descriptor Claude inherits');
  assert.equal(descriptor.protection, 'incomplete');
});

// The files sit at an absolute path no test may write, so the store's reader serves them.
test('a cloud session\'s token files are read in every session, as the run-time trace shows Claude opens them', async () => {
  const values = { '.oauth_token': 'test-value-0000-remote-oauth', '.api_key': 'test-value-0000-remote-key', '.session_ingress_token': 'test-value-0000-remote-ingress' };
  const files = new Map(Object.entries(values).map(([name, value]) => [join('/home/claude/.claude/remote', name), `${value}\n`]));
  const untraced: string[] = [];
  const learned = await claudeCodeOwnCredentials({ env: {}, cwd: '/', read: async (path) => files.get(path), list: async () => [], onUntraced: (site) => untraced.push(site) }, true);
  assert.deepEqual([...learned].sort(), [...Object.values(values), proof(values['.session_ingress_token'])].sort(), 'no CLAUDE_CODE_REMOTE is set');
  assert.deepEqual(untraced, []);
});

/** The header value Claude sends a self-hosted runner's model socket for a session token, as its `ccr-model-v1` proof makes it. */
const proof = (token: string) => `ccr-model-v1-${createHash('sha256').update(`ccr-model-v1:${token}`).digest('hex')}`;

test('the proof Claude sends a self-hosted runner\'s model socket is replaced for each session token: the variable\'s and the file\'s', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [access, ingress] = ['test-value-0000-session-access', 'test-value-0000-session-ingress-2'];
  await writeFiles(home, { ingress: `${ingress}\n` });
  const run = await ambientTurn(t, `proofs ${proof(access)} ${proof(ingress)} end`, home,
    { CLAUDE_CODE_SESSION_ACCESS_TOKEN: access, CLAUDE_SESSION_INGRESS_TOKEN_FILE: join(home, 'ingress') });
  assert.ok(run.text.includes(`proofs ${PLACEHOLDER} ${PLACEHOLDER} end`), run.text.slice(run.text.indexOf('proofs'), run.text.indexOf('proofs') + 200));
});

test('the self-hosted runner\'s environment keys in the home folder are replaced, and one the provider cannot read is untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [saved, setup] = ['test-value-0000-runner-env-key-a1b2c3', 'test-value-0000-runner-setup-key'];
  await writeFiles(home, { 'claude-runner-a1b2c3.key': `${saved}\n`, 'claude-runner-setup.key': setup, 'claude-runner-notes.txt': 'ordinary-runner-notes-0001' });
  const run = await ambientTurn(t, `keys ${saved} ${setup} notes ordinary-runner-notes-0001`, home, {});
  assert.ok(run.text.includes(`keys ${PLACEHOLDER} ${PLACEHOLDER} notes ordinary-runner-notes-0001`), run.text.slice(run.text.indexOf('keys'), run.text.indexOf('keys') + 160));
  assert.equal(run.untraced, 0);
  await chmod(join(home, 'claude-runner-a1b2c3.key'), 0o000);
  const locked = await ambientTurn(t, 'nothing secret', home, {});
  assert.equal(locked.untraced, 1, 'a key the provider cannot read');
  assert.equal(locked.protection, 'incomplete');
});

test('a federation token Claude cached is replaced, at the default cache and the one CLAUDE_CODE_FEDERATION_CACHE_DIR names, even on Bedrock', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [cached, named] = ['test-value-0000-fed-cache-access', 'test-value-0000-fed-named-access'];
  await writeFiles(home, { [`.config/anthropic/credentials/federation/${'0'.repeat(64)}.json`]: { access_token: cached, expires_at: 4102444800 },
    [`cache/${'1'.repeat(64)}.json`]: { access_token: named, expires_at: 4102444800 } });
  const run = await ambientTurn(t, `cached ${cached} named ${named}`, home,
    { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_EC2_METADATA_DISABLED: 'true', CLAUDE_CODE_FEDERATION_CACHE_DIR: join(home, 'cache') });
  assert.ok(run.text.includes(`cached ${PLACEHOLDER} named ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('cached'), run.text.indexOf('cached') + 120));
});

test('a token a JSON store writes with escapes is also replaced as written, the form a tool printing the file shows', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  // On disk: test-value-0000-ant\/escaped\u002dtoken, which decodes to test-value-0000-ant/escaped-token.
  await writeFiles(home, { '.config/anthropic/credentials/default.json': '{"access_token":"test-value-0000-ant\\/escaped\\u002dtoken"}' });
  const run = await ambientTurn(t, 'decoded test-value-0000-ant/escaped-token written test-value-0000-ant\\/escaped\\u002dtoken (1)', home, {});
  assert.ok(run.text.includes(`decoded ${PLACEHOLDER} written ${PLACEHOLDER} (1)`), run.text.slice(run.text.indexOf('decoded'), run.text.indexOf('decoded') + 160));
});

test('raw ambient passwords and stored MCP credentials retain their literal spelling in the guard', async (t) => {
  const home = await temporaryDirectory(t);
  const password = '$TEST_VALUE_0000';
  const secrets = ['${TEST_NAME}', '$UPPER_NAME', '${A} ${B}', 'Bearer ${NAME}'];
  const mcpOAuth = Object.fromEntries(secrets.map((clientSecret, i) => [String(i), { clientSecret }]));
  await writeFiles(home, { '.claude/.credentials.json': { mcpOAuth } });
  const echoed = [password, ...secrets].join(' | ');
  const run = await ambientTurn(t, 'keys ' + echoed + ' end', home, { AZURE_PASSWORD: password });
  assert.ok(run.text.includes('keys ' + Array(5).fill(PLACEHOLDER).join(' | ') + ' end'));
});
