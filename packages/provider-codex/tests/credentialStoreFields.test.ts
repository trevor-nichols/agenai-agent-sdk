// ------------------------------------------------------------------------------------------------
//                credentialStoreFields.test.ts - Each store Codex reads is learned by its credential fields alone, every field classified - Dependencies: ambientCredentials, credentials, storeFieldClasses
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { readCodexAmbientCredentials } from '../src/node/ambientCredentials.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { CODEX_RECORDED_RELEASES } from './support/codexReleases.js';
import { CODEX_STORE_FIELDS, LIBRARY_STORE_FIELDS, type FieldClass } from './support/storeFieldClasses.js';
import { CENSUS, censusRelease } from './support/substitutionCensus.js';

// ------------------------------------------------------------------------------------------------
//                Every Field Classified
// ------------------------------------------------------------------------------------------------

/** What a struct's field-name run in 0.167.2's builds holds besides its fields, as the census recorded it. */
const RUN_RESIDUE: Readonly<Record<string, string>> = {
  AuthDotJson: '', TokenData: 'emailhttps://api.openai.com/profile', AgentIdentityAuthRecord: 'struct UserCodeRespstruct CodeSuccessResp',
  AgentIdentityJwtClaims: 'data did not match any variant of untagged enum Issuerdata did not match any variant of untagged enum Audience',
  BedrockApiKeyAuth: 'struct TokenResponse', BedrockAccessKeysAuth: '', StoredOAuthTokens: '', StoredToken: 'struct StoredToken', FallbackTokenEntry: '',
};
const residue = (run: string | readonly string[] | undefined, names: readonly string[]) => typeof run === 'string' || run === undefined
  ? [...names].sort((left, right) => right.length - left.length).reduce((rest, name) => rest.replaceAll(name, ''), run ?? '')
  : run.filter((name) => !names.includes(name)).join(' ');
const RELEASES = CODEX_RECORDED_RELEASES.map((release) => [release, censusRelease(release)] as const);

test('every field of each Codex store record the census drift-checks is classified, in each release: field counts and field-name runs', () => {
  const counts = RELEASES.flatMap(([release, { watched }]) => Object.entries(watched).flatMap(([platform, structs]) => Object.entries(CODEX_STORE_FIELDS)
    .flatMap(([name, fields]) => structs[name] === undefined ? [] : [[`${release} ${platform} ${name}`, structs[name], [Object.keys(fields).length]] as const])));
  assert.deepEqual(counts.filter(([, recorded, classified]) => recorded.join() !== classified.join()), []);
  assert.equal(counts.length, 10 * RELEASES.length, 'five records watched on each platform of each release');

  const [, oldest] = RELEASES[0]!;
  for (const [release, { fields }] of RELEASES) {
    // A release whose builds keep a struct's names apart, or in another run, holds nothing but its classified fields there.
    const expected = Object.fromEntries(Object.entries(RUN_RESIDUE).map(([name, rest]) => [name, fields[name] === oldest.fields[name] ? rest : '']));
    const runs = Object.keys(CODEX_STORE_FIELDS).map((name) => [name, residue(fields[name], Object.keys(CODEX_STORE_FIELDS[name]!))] as const);
    assert.deepEqual(Object.fromEntries(runs), expected, release);
    assert.equal(residue(fields['aws-config profile keys'], Object.keys(LIBRARY_STORE_FIELDS['aws profile']!)), '', release);
  }
  // Each token cache credential field is one the drift check finds in the binary.
  const caches = ['aws sso cache', 'aws login cache', 'aws login access token'].flatMap((name) => Object.entries(LIBRARY_STORE_FIELDS[name]!)
    .flatMap(([field, kind]) => kind === 'credential' ? [field] : []));
  assert.deepEqual(caches.filter((field) => !(CENSUS as unknown as { reads: Record<string, readonly string[]> }).reads['aws-config token caches']!.includes(field)), []);
});

// ------------------------------------------------------------------------------------------------
//                Only Credential Fields Learned
// ------------------------------------------------------------------------------------------------

/** A value for each field: a credential, or configuration as long as one; `fixed` gives the field a value of its type. */
function filled(store: string, fields: Readonly<Record<string, FieldClass>>, fixed: Readonly<Record<string, unknown>> = {}) {
  return Object.fromEntries(Object.entries(fields).map(([field, kind]) => [field, Object.hasOwn(fixed, field) ? fixed[field]
    : kind.startsWith('credential') ? `test-value-0000-${store}-${field}` : `census-${store}-${field}-ordinary`]));
}

const strings = (value: unknown): string[] => typeof value === 'string' ? [value]
  : Array.isArray(value) ? value.flatMap(strings) : value !== null && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];

test('each store Codex reads teaches only its credential fields: every configuration value stays visible in text', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-fields-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const { AuthDotJson, TokenData, AgentIdentityAuthRecord, BedrockApiKeyAuth, BedrockAccessKeysAuth, FallbackTokenEntry, StoredToken } = CODEX_STORE_FIELDS;
  const google = LIBRARY_STORE_FIELDS;
  const auth = filled('auth', AuthDotJson!, {
    auth_mode: 'chatgpt', last_refresh: '2026-11-24T10:00:00.000000Z',
    tokens: filled('tokens', TokenData!), agent_identity: filled('agent', AgentIdentityAuthRecord!, { plan_type: 'plus', chatgpt_account_is_fedramp: false }),
    bedrock_api_key: filled('bedrock-key', BedrockApiKeyAuth!), bedrock_access_keys: filled('bedrock-keys', BedrockAccessKeysAuth!),
  });
  const files: Readonly<Record<string, unknown>> = {
    '.codex/auth.json': auth,
    '.codex/.credentials.json': { 'census-mcp|0001': filled('oauth', FallbackTokenEntry!, { expires_at: 1767225600000, scopes: ['census.read.scope'], executor_owned: false }) },
    '.codex/secrets/gateway_oauth.json': { 'census-gateway-credential': filled('gateway', StoredToken!, { expires_at: 1767225600 }) },
    'gcp/service-account.json': filled('service', google['google service_account']!, { type: 'service_account' }),
    '.config/gcloud/application_default_credentials.json': filled('adc', google['google authorized_user']!, { type: 'authorized_user' }),
    'gcp/external-user.json': filled('external', google['google external_account_authorized_user']!, { type: 'external_account_authorized_user' }),
    '.aws/sso/cache/census.json': filled('sso', google['aws sso cache']!),
    '.aws/login/cache/census.json': filled('login', google['aws login cache']!, { accessToken: filled('login-access', google['aws login access token']!) }),
    // google-auth's constructors accept these: a workforce user project needs a workforce pool audience, and an
    // impersonation URL names its target principal.
    'gcp/external-account.json': filled('external-account', google['google external_account']!, {
      type: 'external_account', credential_source: { file: join(base, 'gcp', 'subject-token.txt') },
      audience: '//iam.googleapis.com/locations/global/workforcePools/census-ordinary/providers/census-ordinary',
      service_account_impersonation: filled('impersonation', google['google impersonation options']!, { token_lifetime_seconds: 3600 }),
    }),
    'gcp/subject-token.txt': 'test-value-0000-external-subject-token',
    'gcp/impersonated.json': filled('impersonated', google['google impersonated_service_account']!, {
      type: 'impersonated_service_account', delegates: ['census-delegate@census.iam.gserviceaccount.com'], scopes: ['census-scope-ordinary'],
      service_account_impersonation_url: 'https://census.example.com/v1/projects/-/serviceAccounts/census-ordinary@census.iam.gserviceaccount.com:generateAccessToken',
      source_credentials: filled('impersonated-source', google['google authorized_user']!, { type: 'authorized_user' }),
    }),
  };
  const profile = filled('aws', google['aws profile']!);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  await writeFile(join(base, '.aws', 'credentials'), `[census]\n${Object.entries(profile).map(([key, value]) => `${key} = ${String(value)}`).join('\n')}\n`);
  const env = {
    HOME: base, CODEX_HOME: join(base, '.codex'), AWS_PROFILE: 'census',
    GOOGLE_APPLICATION_CREDENTIALS: join(base, 'gcp', 'service-account.json'), CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: join(base, 'gcp', 'external-user.json'),
  };
  const providers = { external: { credential_file: join(base, 'gcp', 'external-account.json') }, impersonated: { credential_file: join(base, 'gcp', 'impersonated.json') } };
  const read = await readCodexAmbientCredentials({ codexHome: join(base, '.codex'), env },
    { cli_auth_credentials_store: 'file', mcp_oauth_credentials_store: 'file', model_providers: providers }, undefined, AbortSignal.timeout(10_000));
  const credentials = createCodexCredentialSet();
  credentials.learnStored(read.values);
  credentials.learnStored(read.configured, undefined, [], 'configured');
  credentials.learnStored(read.documented, 1, [], 'configured');
  const values = [...Object.values(files), profile].flatMap(strings);
  const shown = (value: string) => credentials.replace(`seen ${value} here`) === `seen ${value} here`;

  assert.deepEqual(values.filter((value) => value.startsWith('test-value-0000-') && shown(value)), [], 'every credential field is replaced');
  assert.deepEqual(values.filter((value) => !value.startsWith('test-value-0000-') && value.length >= 8 && !shown(value)), [], 'every configuration field stays visible');
});

test('each library file, as its writer writes it, teaches the credentials it holds and no configuration', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-fields-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const files: Readonly<Record<string, unknown>> = {
    'gcp/service-account.json': {
      type: 'service_account', project_id: 'census-project', private_key_id: 'census-private-key-id', client_email: 'census@census-project.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\ntest-value-0000-library-private-key\n-----END PRIVATE KEY-----\n', token_uri: 'https://oauth2.googleapis.com/token',
    },
    '.config/gcloud/application_default_credentials.json': {
      type: 'authorized_user', client_id: 'census-client.apps.googleusercontent.com', client_secret: 'test-value-0000-library-adc-secret',
      refresh_token: 'test-value-0000-library-adc-refresh', quota_project_id: 'census-project',
    },
    'gcp/external-user.json': {
      type: 'external_account_authorized_user', audience: '//iam.googleapis.com/locations/global/workforcePools/census', client_id: 'census-workforce-client',
      client_secret: 'test-value-0000-library-workforce-secret', refresh_token: 'test-value-0000-library-workforce-refresh', token: 'test-value-0000-library-workforce-token',
      token_url: 'https://sts.googleapis.com/v1/oauthtoken',
    },
    'gcp/external-account.json': {
      type: 'external_account', audience: '//iam.googleapis.com/projects/0/locations/global/workloadIdentityPools/census/providers/census',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: 'https://sts.googleapis.com/v1/token', client_id: 'census-workload-client',
      client_secret: 'test-value-0000-library-workload-secret', credential_source: { file: join(base, 'gcp', 'subject-token.txt') },
    },
    'gcp/subject-token.txt': 'test-value-0000-library-subject-token',
    '.aws/sso/cache/census.json': {
      startUrl: 'https://census.awsapps.com/start', region: 'us-east-1', accessToken: 'test-value-0000-library-sso-access', expiresAt: '2099-01-01T00:00:00Z',
      clientId: 'census-sso-client-id', clientSecret: 'test-value-0000-library-sso-client-secret', registrationExpiresAt: '2099-01-01T00:00:00Z',
      refreshToken: 'test-value-0000-library-sso-refresh',
    },
    // The client registration `aws sso login` (AWS CLI v2's auth-code flow) caches beside the token.
    '.aws/sso/cache/0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c.json': {
      clientId: 'census-registration-client-id', clientSecret: 'test-value-0000-library-registration-secret', expiresAt: '2099-01-01T00:00:00Z',
      scopes: ['sso:account:access'], grantTypes: ['authorization_code', 'refresh_token'],
    },
    '.aws/login/cache/census.json': {
      accessToken: {
        accessKeyId: 'census-login-access-key-id', secretAccessKey: 'test-value-0000-library-login-secret', sessionToken: 'test-value-0000-library-login-session',
        accountId: '000000000000', expiresAt: '2099-01-01T00:00:00Z',
      },
      tokenType: 'aws_sigv4', clientId: 'arn:aws:signin:::devtools/same-device', refreshToken: 'test-value-0000-library-login-refresh',
      idToken: 'test-value-0000-library-login-id-token', dpopKey: '-----BEGIN EC PRIVATE KEY-----\ntest-value-0000-library-dpop-key\n-----END EC PRIVATE KEY-----\n',
    },
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), typeof content === 'string' ? content : JSON.stringify(content));
  }
  await writeFile(join(base, '.aws', 'credentials'),
    '[census]\naws_access_key_id = census-library-access-key-id\naws_secret_access_key = test-value-0000-library-aws-secret\naws_session_token = test-value-0000-library-aws-session\nregion = us-east-1\n');
  const env = {
    HOME: base, CODEX_HOME: join(base, '.codex'), AWS_PROFILE: 'census',
    GOOGLE_APPLICATION_CREDENTIALS: join(base, 'gcp', 'service-account.json'), CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: join(base, 'gcp', 'external-user.json'),
  };
  const read = await readCodexAmbientCredentials({ codexHome: join(base, '.codex'), env }, {
    cli_auth_credentials_store: 'file', mcp_oauth_credentials_store: 'file',
    model_providers: { external: { credential_file: join(base, 'gcp', 'external-account.json') } },
  }, undefined, AbortSignal.timeout(10_000));
  const credentials = createCodexCredentialSet();
  credentials.learnStored(read.values);
  const values = [...Object.values(files).flatMap(strings), 'census-library-access-key-id', 'test-value-0000-library-aws-secret', 'test-value-0000-library-aws-session'];
  const shown = (value: string) => credentials.replace(`seen ${value} here`) === `seen ${value} here`;

  assert.deepEqual(values.filter((value) => value.includes('test-value-0000-') && shown(value)), [], 'every credential is replaced');
  assert.deepEqual(values.filter((value) => !value.includes('test-value-0000-') && value.length >= 8 && !shown(value)), [], 'every configuration value stays visible');
});

test('a personal access token is learned as the string Codex writes; a record in its place teaches nothing by length', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-fields-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(join(base, '.codex'), { recursive: true });
  const read = async (personal: unknown) => {
    await writeFile(join(base, '.codex', 'auth.json'), JSON.stringify({ auth_mode: 'personalAccessToken', personal_access_token: personal }));
    return (await readCodexAmbientCredentials({ codexHome: join(base, '.codex'), env: { HOME: base, CODEX_HOME: join(base, '.codex') } },
      { cli_auth_credentials_store: 'file' }, undefined, AbortSignal.timeout(10_000))).values;
  };

  assert.deepEqual({
    string: (await read('test-value-0000-personal-access-token')).map(({ text }) => text).includes('test-value-0000-personal-access-token'),
    record: await read({ issued_at: '2026-11-24T10:00:00.000000Z', subject: 'census-personal-subject-ordinary' }),
  }, { string: true, record: [] });
});

test('a field no classification lists fails closed at the 8-character floor in every store, at any depth, and so does an object under a configuration field', async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-store-fields-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const files: Readonly<Record<string, unknown>> = {
    '.codex/auth.json': { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test-value-0000-known-key', session_blob: 'test-value-0000-neutral-auth-blob',
      last_refresh: { token: 'test-value-0000-nested-refresh' }, flag: 'on',
      future: { a: { b: { c: { d: { e: { f: { g: { h: { i: 'test-value-0000-ten-levels-deep' } } } } } } } } } },
    '.codex/.credentials.json': { 'census|0001': { server_name: 'census-server-ordinary', opaque: 'test-value-0000-neutral-oauth', scopes: ['census-scope-ordinary'] } },
    '.codex/secrets/gateway_oauth.json': { census: { authorization_id: 'census-gateway-ordinary', opaque: 'test-value-0000-neutral-gateway' } },
    '.config/gcloud/application_default_credentials.json': { type: 'authorized_user', client_id: 'census-client-ordinary',
      client_secret: 'test-value-0000-google-secret', refresh_token: 'test-value-0000-google-refresh', secondary: 'test-value-0000-neutral-google' },
    'gcp/future.json': { type: 'future_account', audience: 'test-value-0000-unknown-type' },
    '.aws/sso/cache/census.json': { startUrl: 'https://census.example.com/start', bearerToken: 'test-value-0000-neutral-sso' },
    '.aws/login/cache/census.json': { clientId: 'census-login-client-ordinary', accessToken: { accessKeyId: 'census-access-key-ordinary', extra: 'test-value-0000-neutral-login' } },
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(base, path)), { recursive: true });
    await writeFile(join(base, path), JSON.stringify(content));
  }
  const env = { HOME: base, CODEX_HOME: join(base, '.codex'), GOOGLE_APPLICATION_CREDENTIALS: join(base, 'gcp', 'future.json') };
  const read = await readCodexAmbientCredentials({ codexHome: join(base, '.codex'), env },
    { cli_auth_credentials_store: 'file', mcp_oauth_credentials_store: 'file' }, undefined, AbortSignal.timeout(10_000));
  const credentials = createCodexCredentialSet();
  credentials.learnStored(read.values);
  const values = Object.values(files).flatMap(strings);
  const shown = (value: string) => credentials.replace(`seen ${value} here`) === `seen ${value} here`;

  assert.deepEqual(values.filter((value) => value.includes('test-value-0000-') && shown(value)), [], 'every unclassified or nested value is replaced');
  assert.deepEqual(values.filter((value) => !value.includes('test-value-0000-') && !shown(value)), [], 'every configuration value stays visible');
});
