// ------------------------------------------------------------------------------------------------
//                credentialVariableTurns.test.ts - Claude Code's credential variables and headers through the driver
// ------------------------------------------------------------------------------------------------
// Ordinary values beside credentials stay as written, header maps fail closed, a blank value is never protected
// (tests/support/blankValues.ts; every route with every blank runs in tests/exhaustive/credentialBlankValues.test.ts), D56's
// union at a cut, and the collection never alters the environment it reads (tests/credentialVariables.test.ts holds the lists).

import assert from 'node:assert/strict';
import test from 'node:test';

import { claudeCodeLearnedText, CLAUDE_CODE_AMBIENT_VARIABLES, CLAUDE_CODE_HEADER_MAP_VARIABLES, CLAUDE_CODE_OTEL_HEADER_VARIABLES,
  CLAUDE_CODE_SIGN_IN_VARIABLES, claudeCodeHeaderSecrets } from '../src/node/credentialVariables.js';
import { createClaudeCodeRedactor } from '../src/node/credentialText.js';
import { claudeCodeCredentialValues, createClaudeCodeEnvironments } from '../src/node/environment.js';
import { joinedSpellings } from './support/credentialSourceContract.js';
import { checkSuppliedValue, variableTurn } from './support/credentialVariableChecks.js';
import { blankValueTest } from './support/blankValues.js';
import { openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { PLACEHOLDER } from './support/routes.js';
import { upstreamEchoing as echoing } from './support/upstreamEcho.js';

const LISTED = new Set<string>([...CLAUDE_CODE_SIGN_IN_VARIABLES, ...CLAUDE_CODE_AMBIENT_VARIABLES, ...CLAUDE_CODE_HEADER_MAP_VARIABLES,
  ...CLAUDE_CODE_OTEL_HEADER_VARIABLES]);

test('through the driver, flags, versions and trace ids in headers leave ordinary text unchanged, and secret names never leak', { timeout: 60_000 }, async (t) => {
  const rows: readonly (readonly [string, string, boolean])[] = [
    ['X-Example-Features', '1', false], ['X-Example-Features', 'on', false], ['anthropic-version', '2023-06-01', false],
    ['api-version', 'v2', false], ['x-datadog-trace-id', '1234567', false],
    ['X-Bypass-Cache', '1', false], ['X-Compass-Mode', 'on', false], ['X-Credit-Tier', 'gold', false],
    ['x-goog-api-key', 'gk-zq7wx2', true], ['PRIVATE-TOKEN', 'pt-9xwkq3', true], ['X-Signature', 'sg-4rvmn8', true],
  ];
  const text = async (value: string, headers?: string) => {
    const { instance, directory } = await openTestInstance(t, [echoing(`the value ${value} stays`)], {
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!, ...(headers ? { ANTHROPIC_CUSTOM_HEADERS: headers } : {}) },
    });
    const { session } = await openTestSession(instance, directory);
    const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
    await session.close({ reason: 'shutdown' });
    return { deltas: turn.events.filter((event) => event.type === 'content.delta').map((event) => (event.payload as { delta: string }).delta).join(''),
      published: JSON.stringify(turn.outputs) };
  };
  for (const [name, value, secret] of rows) {
    const [plain, configured] = [await text(value), await text(value, `${name}: ${value}`)];
    if (secret) {
      assert.ok(!configured.published.includes(value), `${name}: ${value} leaked`);
      assert.ok(configured.deltas.includes('the value [REDACTED] stays'), `${name}: ${configured.deltas}`);
    } else {
      assert.ok(plain.deltas.includes(`the value ${value} stays`));
      assert.equal(configured.deltas, plain.deltas, `${name}: ${value} altered ordinary text`);
    }
  }
});

test('ANTHROPIC_CUSTOM_HEADERS fails closed: scheme, secret-named and unclassified values are replaced, and x-region stays ordinary', async (t) => {
  const [token, goog, team] = ['FAKE-custom-header-bearer-token-0000', 'FAKE-goog-api-key-0000', 'platform-blue'];
  const { instance, directory } = await openTestInstance(t, [echoing(`${token} ${goog} ${team} in us-east-1`)], {
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!,
      ANTHROPIC_CUSTOM_HEADERS: `x-region: us-east-1\nx-goog-api-key: ${goog}\nX-Team: ${team}\nAuthorization: Bearer ${token}` },
  });
  const { session } = await openTestSession(instance, directory);
  const published = JSON.stringify((await runTestTurn(session as never, 'Name the capital.', () => undefined)).outputs);
  assert.ok(published.includes('upstream said [REDACTED] [REDACTED] [REDACTED] in us-east-1 here'));
});

for (const name of ['AWS_SECURITY_TOKEN', 'CLAUDE_CODE_MARKETPLACE_LOGIN_PASSWORD', 'CLAUDE_CODE_SESSION_IDENTITY_TOKEN', 'S3_SECRET_ACCESS_KEY', ...joinedSpellings]) {
  test(`a supplied ${name} stays available to Claude but out of probes and published text`, async (t) => {
    const token = 'FAKE-identity-"inert"-0000';
    await checkSuppliedValue(t, name, token);
    const env = { [name]: token };
    const { harness, probe } = createClaudeCodeEnvironments({ env, credentials: 'harness-login' });
    assert.equal(harness[name], token);
    assert.ok(!Object.hasOwn(probe, name));
  });
}

test('an explicit key replaces an inherited key at SDK startup while both stay masked beside application-only secrets', async (t) => {
  const inherited = 'FAKE-inherited-key-1234';
  const apiKey = 'FAKE-explicit-key-1234';
  const extra = 'FAKE-application-only-1234';
  const env = { ANTHROPIC_API_KEY: inherited };
  const options = { credentials: { apiKey }, extraSecretValues: [extra], hidden: [inherited, apiKey, extra] };
  await variableTurn(t, env, `keys ${inherited} and ${apiKey}, extra ${extra}.`, 'keys [REDACTED] and [REDACTED], extra [REDACTED].', options);
  const ordinary = 'keys kept on the counter.';
  await variableTurn(t, env, ordinary, ordinary, options);
  await variableTurn(t, {}, ordinary, ordinary);
});

test('non-secret sign-in configuration with short common values (a region, a project, a base URL) leaves ordinary text unaltered', { timeout: 30_000 }, async (t) => {
  // Identifiers and configuration Claude Code reads beside its credentials; none of them is a secret (checklist item 6).
  const env = { AWS_REGION: 'echo', ANTHROPIC_VERTEX_PROJECT_ID: 'notes', CLOUD_ML_REGION: 'touch', ANTHROPIC_BASE_URL: 'https://example.invalid', AWS_PROFILE: 'file' };
  assert.ok(Object.keys(env).every((name) => !LISTED.has(name)));
  const published = async (extra: Record<string, string>) => {
    const { instance, directory } = await openTestInstance(t, ['native-turn'], { env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!, ...extra } });
    const { session } = await openTestSession(instance, directory);
    const turn = await runTestTurn(session as never, 'Run it.', (request) => request.requestKind === 'approval'
      ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'allow-once' as never } : undefined);
    await session.close({ reason: 'shutdown' });
    return JSON.stringify(turn.events.map((event) => event.type === 'content.delta' || event.type === 'item.completed' || event.type === 'request.opened' ? event.payload : event.type))
      .split(directory).join('<workspace>').replace(/:[0-9a-f]{12}:/gu, ':<nonce>:');
  };
  const [plain, configured] = [await published({}), await published(env)];
  assert.ok(['echo', 'notes', 'touch', 'file'].every((word) => plain.includes(word)), 'the values appear in the recording\'s own text');
  assert.equal(configured, plain);
  assert.ok(!configured.includes('[REDACTED]'));
});


blankValueTest('default', 'a blank or whitespace-only value is never protected on any route (one blank each, in turn), and a padded one is protected raw and trimmed');

test('D56\'s union at a cut: a credential-named value whose scheme token is protected alone settles as one placeholder, never its scheme word before it', () => {
  const learned = claudeCodeHeaderSecrets('DB_PASSWORD', 'mutual octopus-river');
  const cut = (text: string) => {
    const stream = createClaudeCodeRedactor(learned).stream();
    return stream.push('value', 0, text) + stream.settle();
  };
  assert.equal(cut('DB_PASSWORD: mutual octopus'), `DB_PASSWORD: ${PLACEHOLDER}`, 'the held run covers at least half the token');
  assert.equal(cut('DB_PASSWORD: mutual octo'), 'DB_PASSWORD: mutual octo');
  assert.equal(cut('DB_PASSWORD: mutual '), 'DB_PASSWORD: mutual ', 'under half of every value it may begin, a held fragment is text');
});

test('credential collection preserves every native environment byte, including a scheme-valued header', () => {
  const env = { ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Signature keyId=xx', AZURE_PASSWORD: 'Signature keyId=xx', X_REGION: '  east  ' };
  const original = { ...env };
  const environments = createClaudeCodeEnvironments({ env, credentials: 'harness-login' });
  const block = '-----BEGIN ENCRYPTED PRIVATE KEY-----\ntest-value-0000\n-----END ENCRYPTED PRIVATE KEY-----';
  const attempts: string[][] = [];
  const secrets = claudeCodeCredentialValues({ environments, credentials: 'harness-login', extraSecretValues: [block],
    locked: (_block, passphrases) => attempts.push([...passphrases]) });
  assert.deepEqual(attempts, [[block, env.AZURE_PASSWORD, 'keyId=xx']]);
  assert.deepEqual(env, original);
  assert.deepEqual(environments.harness, original);
  assert.ok(secrets.some((entry) => typeof entry !== 'string' && entry.text === env.AZURE_PASSWORD));
  assert.ok(secrets.filter((entry) => claudeCodeLearnedText(entry) === env.AZURE_PASSWORD)
    .every((entry) => typeof entry !== 'string' && entry.tokenStart === 'Signature '.length));
});
