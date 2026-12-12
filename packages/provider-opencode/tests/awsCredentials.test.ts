// ------------------------------------------------------------------------------------------------
//                awsCredentials.test.ts - Every credential the AWS stores hold, learned whole at the 8-character floor (item 6, D59)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';
import { credentialToolEcho, readCredentialToolEcho } from './support/credentialToolEcho.js';
import { createOpenCodeHarness } from './support/harness.js';

/** The whole value replaced, never a part of it. */
const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const AMBIENT = { status: 'incomplete', reasons: ['ambient_credentials_untraced'] };
const PROSE = 'Run npm test; the latest tests passed, testing done.';
/** Instance metadata off: a Bedrock provider in use then derives keys only from what the stores configure. */
const NO_METADATA = { AWS_EC2_METADATA_DISABLED: 'true' };

/** OpenCode 2.2.5's `GET /api/provider`: OpenAI, and Bedrock with `settings` when it is a provider OpenCode can use. */
const providers = (bedrock?: Readonly<Record<string, unknown>>) => ({ location: { directory: '/srv/agenai/workspace' }, data: [
  { id: 'openai', integrationID: 'openai', name: 'OpenAI', activation: 'auto', package: '@opencode/ai/providers/openai/responses', settings: {} },
  ...(bedrock ? [{ id: 'amazon-bedrock', integrationID: 'amazon-bedrock', name: 'Amazon Bedrock', activation: 'enabled',
    package: '@opencode/ai/providers/amazon-bedrock', settings: bedrock }] : []),
] });

async function guarded(input: Readonly<{ bedrock?: Readonly<Record<string, unknown>>; files: Readonly<Record<string, string>>; env?: Readonly<Record<string, string>> }>) {
  const scene = openCodeConfigurationScene({ files: input.files, report: openCodeProjectReport({ providers: { openai: { settings: {} } } }),
    providers: providers(input.bedrock), env: { OPENCODE_CONFIG_CONTENT: '{}', ...input.env } });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}

const LOCALSTACK = '[localstack]\naws_access_key_id = test\naws_secret_access_key = test\n';
const MOTO = '[profile local]\naws_access_key_id = testing\naws_secret_access_key = testing\n';
const WORK = '[work]\naws_access_key_id = AKIAWORK00000000\naws_secret_access_key = test-value-0000-workkey\n';

test('LocalStack\'s and moto\'s short test keys stay ordinary text below the 8-character floor, whichever profile a Bedrock route selects', async () => {
  for (const [files, bedrock] of [[{ 'home/.aws/credentials': LOCALSTACK }, undefined], [{ 'home/.aws/credentials': LOCALSTACK }, { profile: 'localstack' }],
    [{ 'home/.aws/config': MOTO }, { profile: 'local' }]] as const) {
    const guard = await guarded({ files, ...(bedrock ? { bedrock } : {}), env: NO_METADATA });
    assert.equal(guard.redact(PROSE), PROSE, JSON.stringify(files));
  }
});

test('review 17\'s [default] test keys stay ordinary for a Bedrock route that signs with a stored key: nothing needs to know which route signs', async () => {
  const guard = await guarded({ bedrock: { region: 'us-east-1' }, files: { 'home/.aws/credentials': LOCALSTACK.replace('[localstack]', '[default]') },
    env: NO_METADATA });
  assert.equal(guard.redact('Run npm test; the latest tests passed.'), 'Run npm test; the latest tests passed.');
  assert.deepEqual(guard.protection(), { status: 'complete' });
});

test('review 17\'s [work] keys are protected whatever signs the route: a bearer token in the environment or the settings, or no Bedrock '
  + 'provider at all', async () => {
  for (const [bedrock, env] of [[{ region: 'us-east-1' }, { AWS_BEARER_TOKEN_BEDROCK: 'test-value-0000-bearer' }],
    [{ region: 'us-east-1', apiKey: 'literal-configured-key-0000' }, {}], [undefined, {}]] as const) {
    const guard = await guarded({ files: { 'home/.aws/credentials': WORK }, ...(bedrock ? { bedrock } : {}), env });
    for (const value of ['AKIAWORK00000000', 'test-value-0000-workkey']) assert.equal(hidden(guard, value), true, `${value} ${JSON.stringify(bedrock)}`);
  }
});

test('the SDK\'s own session and container tokens, which OpenCode does not document, are learned at the floor: LocalStack\'s `test` '
  + 'session token stays ordinary', async () => {
  const short = await guarded({ files: {}, env: { AWS_SESSION_TOKEN: 'test', AWS_CONTAINER_AUTHORIZATION_TOKEN: 'testing', ...NO_METADATA } });
  assert.equal(short.redact(PROSE), PROSE);
  const long = await guarded({ files: {}, env: { AWS_SESSION_TOKEN: 'test-value-0000-session-token', AWS_CONTAINER_AUTHORIZATION_TOKEN: 'test-value-0000-container-token' } });
  for (const value of ['test-value-0000-session-token', 'test-value-0000-container-token']) assert.equal(hidden(long, value), true, value);
});

test('every section of both shared files is learned, each file\'s own value of a key both set included, as the shared-ini loader parses '
  + 'them: a ; or # after whitespace starts a comment, one inside a value does not', async () => {
  const guard = await guarded({ files: {
    'home/.aws/config': '[profile work]\nregion = eu-west-1 ; Ireland\naws_access_key_id=AKIACONFIGFILE00\naws_secret_access_key = literal-config-secret-0000\n'
      + '[default]\naws_session_token = literal-default-session-0000 ;rotated\n',
    'home/.aws/credentials': '[work]\naws_access_key_id = AKIACREDSFILE000\naws_secret_access_key = secret#with-hash-0000\n[other]\n'
      + 'aws_access_key_id = AKIAOTHERPROF000\naws_secret_access_key = literal-other-secret-0000\n',
  }, env: NO_METADATA });
  for (const value of ['AKIACONFIGFILE00', 'literal-config-secret-0000', 'literal-default-session-0000', 'AKIACREDSFILE000', 'secret#with-hash-0000',
    'AKIAOTHERPROF000', 'literal-other-secret-0000']) assert.equal(hidden(guard, value), true, value);
  assert.equal(guard.redact('eu-west-1, rotated, Ireland'), 'eu-west-1, rotated, Ireland');
});

const login = (directory: string) => ({ [`${directory}/one.json`]: JSON.stringify({
  accessToken: { accessKeyId: 'ASIALOGINCACHE00', secretAccessKey: 'literal-login-secret-0000', sessionToken: 'literal-login-session-0000', accountId: '1' },
  clientId: 'client', refreshToken: 'literal-login-refresh-0000', dpopKey: 'literal-dpop-key-0000' }) });

test('every token the SSO and login caches hold, and every web identity token file a profile or the environment names, is learned '
  + 'with no profile naming it selected', async () => {
  const guard = await guarded({ files: {
    'home/.aws/config': '[profile ci]\nrole_arn = arn:aws:iam::123456789012:role/ci\nweb_identity_token_file = /dev/null/never\n'
      + '[profile ci2]\nrole_arn = arn:aws:iam::123456789012:role/ci\nweb_identity_token_file = token.jwt\n',
    'proj/token.jwt': 'literal-web-identity-0000', 'proj/env.jwt': 'literal-env-identity-0000',
    'home/.aws/sso/cache/0123.json': JSON.stringify({ accessToken: 'literal-sso-access-0000', refreshToken: 'literal-sso-refresh-0000' }),
    'home/.aws/sso/cache/botocore-client-corp.json': JSON.stringify({ clientId: 'client', clientSecret: 'literal-sso-client-secret-0000' }),
    ...login('home/.aws/login/cache'),
  }, env: { AWS_WEB_IDENTITY_TOKEN_FILE: 'env.jwt' } });
  for (const value of ['literal-web-identity-0000', 'literal-env-identity-0000', 'literal-sso-access-0000', 'literal-sso-refresh-0000',
    'literal-sso-client-secret-0000', 'ASIALOGINCACHE00', 'literal-login-secret-0000', 'literal-login-session-0000', 'literal-login-refresh-0000',
    'literal-dpop-key-0000']) assert.equal(hidden(guard, value), true, value);
});

test('a fresh tool echo of the AWS SSO CreateToken JSON masks the client secret and refresh token', async () => {
  const clientId = 'fixture-client-id';
  const clientSecret = 'test-value-0000-sso-client-"secret';
  const refreshToken = 'test-value-0000-sso-refresh-\\token';
  const scene = openCodeConfigurationScene({ written: {}, env: NO_METADATA, files: {
    'home/.aws/sso/cache/fixture.json': JSON.stringify({ clientId, clientSecret, refreshToken }),
  } });
  const body = JSON.stringify({ clientId, clientSecret, grantType: 'refresh_token', refreshToken });
  try {
    const harness = await createOpenCodeHarness({ events: [credentialToolEcho([body])] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      const output = await readCredentialToolEcho(harness, scene.project);
      assert.equal(output, JSON.stringify({ clientId, clientSecret: '[REDACTED]', grantType: 'refresh_token', refreshToken: '[REDACTED]' }));
      for (const secret of [clientSecret, refreshToken]) assert.ok(!output.includes(JSON.stringify(secret)));
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
});

test('one unreadable entry never costs the others: a token file that is a directory, an unreadable config file, and a cache directory '
  + 'that cannot be listed each leave every other profile\'s keys learned, and each is reported untraced', { skip: process.getuid?.() === 0 && 'root reads every file' },
async () => {
  const cases: readonly (readonly [string, Readonly<Record<string, string>>, string, number])[] = [
    ['a token file that is a directory', { 'home/.aws/config': '[profile ci]\nrole_arn = arn:aws:iam::123456789012:role/ci\nweb_identity_token_file = tokens\n',
      'proj/tokens/.keep': '' }, 'proj/tokens', 0o755],
    ['an unreadable config file', { 'home/.aws/config': '[profile other]\naws_access_key_id = AKIAOTHER0000000\naws_secret_access_key = test-value-0000-other\n' },
      'home/.aws/config', 0o000],
    ['an SSO cache that cannot be listed', { 'home/.aws/sso/cache/0123.json': JSON.stringify({ accessToken: 'literal-sso-access-0000' }) },
      'home/.aws/sso/cache', 0o300],
  ];
  for (const [label, files, locked, mode] of cases) {
    const scene = openCodeConfigurationScene({ files: { 'home/.aws/credentials': WORK, ...files }, report: openCodeProjectReport({ providers: { openai: { settings: {} } } }),
      providers: providers(), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
    try {
      chmodSync(join(scene.root, locked), mode);
      const guard = await openCodeGuardAfter(scene, 'spawn');
      for (const value of ['AKIAWORK00000000', 'test-value-0000-workkey']) assert.equal(hidden(guard, value), true, `${label}: ${value}`);
      assert.deepEqual(guard.protection(), AMBIENT, label);
    } finally {
      chmodSync(join(scene.root, locked), 0o755);
      scene.dispose();
    }
  }
});

test('a login cache directory the environment names relative is resolved against OpenCode\'s working directory', async () => {
  const guard = await guarded({ env: { AWS_LOGIN_CACHE_DIRECTORY: 'logins' }, files: login('proj/logins') });
  assert.equal(hidden(guard, 'literal-login-secret-0000'), true);
});

test('the keys the SDK derives are untraced only once OpenCode can use a Bedrock provider: from a deriving profile, the environment\'s '
  + 'web identity or container source, or instance metadata unless disabled', async () => {
  const deriving = ['[profile tool]\ncredential_process = /usr/local/bin/aws-vault export --format=json\n',
    '[profile admin]\nrole_arn = arn:aws:iam::123456789012:role/admin\nsource_profile = base\n',
    '[profile corp]\nsso_session = corp\nsso_account_id = 123456789012\nsso_role_name = dev\n',
    '[profile console]\nlogin_session = arn:aws:iam::123456789012:user/dev\n'];
  for (const config of deriving) {
    assert.deepEqual((await guarded({ files: { 'home/.aws/config': config }, env: NO_METADATA })).protection(), { status: 'complete' }, config);
    assert.deepEqual((await guarded({ bedrock: {}, files: { 'home/.aws/config': config }, env: NO_METADATA })).protection(), AMBIENT, config);
  }
  for (const env of [{ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: '/v2/credentials' }, { AWS_WEB_IDENTITY_TOKEN_FILE: 'none.jwt' }] as Readonly<Record<string, string>>[]) {
    assert.deepEqual((await guarded({ bedrock: {}, files: {}, env: { ...NO_METADATA, ...env } })).protection(), AMBIENT, JSON.stringify(env));
  }
  assert.deepEqual((await guarded({ bedrock: {}, files: { 'home/.aws/credentials': WORK } })).protection(), AMBIENT);
  assert.deepEqual((await guarded({ bedrock: {}, files: { 'home/.aws/credentials': WORK }, env: NO_METADATA })).protection(), { status: 'complete' });
});

test('OpenCode\'s providers judged again: nothing is untraced before OpenCode reports them, a Bedrock provider it reports later makes '
  + 'the derived keys untraced, and an OpenCode without the report has its configuration judged', async () => {
  const scene = openCodeConfigurationScene({ files: { 'home/.aws/config': '[profile tool]\ncredential_process = /usr/local/bin/tool\n' },
    report: openCodeProjectReport({ providers: { 'amazon-bedrock': { settings: {} } } }), providers: providers(), env: { OPENCODE_CONFIG_CONTENT: '{}', ...NO_METADATA } });
  try {
    const { providers: _report, ...unreported } = scene;
    assert.deepEqual((await openCodeGuardAfter(unreported, 'spawn')).protection(), { status: 'complete' });
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.deepEqual(guard.protection(), { status: 'complete' });
    await guard.observeReports({ providers: providers({}) }, { directory: scene.project, launched: { env: scene.env, cwd: scene.project } });
    assert.deepEqual(guard.protection(), AMBIENT);
    assert.deepEqual((await openCodeGuardAfter({ ...scene, providers: null }, 'spawn')).protection(), AMBIENT);
  } finally {
    scene.dispose();
  }
});

test('the untraced count is the latest judgement\'s: one that began earlier and finished later never replaces it', async () => {
  const many = Array.from({ length: 11_000 }, (_, index) => `[p${index}]\naws_access_key_id = AKIA${String(index).padStart(12, '0')}\n`).join('');
  const scene = openCodeConfigurationScene({ files: { 'home/.aws/credentials': many }, providers: providers(),
    report: openCodeProjectReport({ providers: { openai: { settings: {} } } }), env: { OPENCODE_CONFIG_CONTENT: '{}', ...NO_METADATA } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.deepEqual(guard.protection(), { status: 'complete' });
    const context = { directory: scene.project, launched: { env: scene.env, cwd: scene.project } };
    // The later judgement's deadline has passed, so it ends at once with its files unread; the earlier one reads them all.
    const earlier = guard.observeReports({ providers: providers() }, context);
    const later = guard.observeReports({ providers: providers() }, { ...context, signal: AbortSignal.abort() });
    await Promise.all([earlier, later]);
    assert.deepEqual(guard.protection(), AMBIENT);
  } finally {
    scene.dispose();
  }
});
