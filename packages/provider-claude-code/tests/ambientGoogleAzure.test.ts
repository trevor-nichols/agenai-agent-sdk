// ------------------------------------------------------------------------------------------------
//                ambientGoogleAzure.test.ts - Claude Code's Google and Azure credential files, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// On a Google Cloud route Claude's google-auth-library reads one application default credentials file;
// on Foundry without a key its DefaultAzureCredential may read a certificate or a federated token file.
// What each file holds is replaced wherever a turn echoes it, and an ordinary value (an email, a client
// id) stays; the bearer Claude then sends is minted from the file, never in it, so the route is untraced
// as well (readiness, one diagnostic, the first turn's warning). Fake values only.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { googleFixtureCertificate } from './support/credentialSources.js';
import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, PLACEHOLDER, VERTEX, writeFiles } from './support/ambientTurns.js';

const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nFAKEpemBodyForTestsOnly0000000000000000000000000001\n-----END PRIVATE KEY-----\n';
const WELL_KNOWN = '.config/gcloud/application_default_credentials.json';
const USER = Object.freeze({ type: 'authorized_user', client_id: 'fake-client-0001.apps.googleusercontent.com',
  client_secret: 'FAKE-client-secret-000000000001', refresh_token: '1//FAKE-refresh-token-0000000000000001' });

test('Vertex: a service account file the variable names has its private key replaced, in either form; its email stays; its token is untraced', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const account = { type: 'service_account', project_id: 'fake-project-0001', private_key_id: 'fake-key-id-0001', private_key: PRIVATE_KEY,
    client_email: 'fake-agent@fake-project-0001.iam.gserviceaccount.com', client_id: '000000000000000000001' };
  await writeFiles(home, { 'keys/account.json': account });
  const run = await ambientTurn(t, `file ${JSON.stringify(account)} raw ${PRIVATE_KEY}`, home,
    { ...VERTEX, GOOGLE_APPLICATION_CREDENTIALS: join(home, 'keys', 'account.json') });
  assert.ok(!run.text.includes('FAKEpemBodyForTestsOnly'), 'the private key is never published');
  assert.ok(run.text.includes(account.client_email) && run.text.includes(account.private_key_id), 'its identifiers stay');
  assert.equal(run.untraced, 1, 'the access token the library mints from it is untraced');
  assert.ok(run.warned);
  assert.equal(run.protection, 'incomplete');
});

test('Vertex: gcloud\'s well-known authorized user file has its client secret and refresh token replaced; its client id stays', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { [WELL_KNOWN]: USER });
  const run = await ambientTurn(t, `id ${USER.client_id} secret ${USER.client_secret} refresh ${USER.refresh_token}`, home, VERTEX);
  assert.ok(run.text.includes(`id ${USER.client_id} secret ${PLACEHOLDER} refresh ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('id '), run.text.indexOf('id ') + 160));
  assert.equal(run.untraced, 1);
  assert.equal(run.protection, 'incomplete');
});

test('Anthropic on Google Cloud reads the same file; the well-known file is learned even when the variable names another', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { [WELL_KNOWN]: USER });
  const cloud = { CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: 'on', ANTHROPIC_GOOGLE_CLOUD_PROJECT: 'fake-project-0001' };
  const read = await ambientTurn(t, `secret ${USER.client_secret}`, home, cloud);
  assert.ok(read.text.includes(`secret ${PLACEHOLDER}`));
  const missing = await ambientTurn(t, `secret ${USER.client_secret}`, home, { ...VERTEX, GOOGLE_APPLICATION_CREDENTIALS: join(home, 'absent.json') });
  assert.ok(missing.text.includes(`secret ${PLACEHOLDER}`), 'both files are read, whichever the library would select (D59)');
});

test('Vertex: an external account\'s subject token file and an impersonation\'s source credentials are replaced; both are untraced', { timeout: 60_000 }, async (t) => {
  const subject = 'eyJFAKEsubjectToken.000000000000000001.sig';
  const files: Record<string, (home: string) => Readonly<{ file: unknown; secrets: readonly string[] }>> = {
    external_account: (home) => ({ secrets: [subject], file: { type: 'external_account', audience: '//iam.googleapis.com/fake', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      token_url: 'https://sts.googleapis.com/v1/token', credential_source: { file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: 'id_token' } } } }),
    impersonated_service_account: () => ({ secrets: [USER.refresh_token], file: { type: 'impersonated_service_account',
      service_account_impersonation_url: 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/fake@fake.iam.gserviceaccount.com:generateAccessToken',
      source_credentials: USER } }),
  };
  for (const [type, arrange] of Object.entries(files)) {
    const home = await temporaryDirectory(t);
    const { file, secrets } = arrange(home);
    await writeFiles(home, { [WELL_KNOWN]: file, 'subject.json': { id_token: subject } });
    const run = await ambientTurn(t, `fake-project-0001 holds ${secrets.join(' ')}.`, home, VERTEX);
    assert.ok(run.text.includes(`fake-project-0001 holds ${secrets.map(() => PLACEHOLDER).join(' ')}.`), `${type}: replaced`);
    assert.equal(run.untraced, 1, `${type}: untraced`);
  }
});

test('Vertex: an executable\'s cached response, a URL source\'s token and the Basic credential a client makes are replaced; all untraced', { timeout: 120_000 }, async (t) => {
  const pool = { audience: '//iam.googleapis.com/locations/global/workforcePools/fake/providers/fake', token_url: 'https://sts.googleapis.com/v1/token' };
  const response = (type: string, field: string, value: string) => JSON.stringify({ version: 1, success: true, token_type: `urn:ietf:params:oauth:token-type:${type}`,
    [field]: value, expiration_time: 4102444800 });
  const basic = (id: string, secret: string) => Buffer.from(`${id}:${secret}`, 'utf8').toString('base64');
  const executable = (home: string) => ({ ...pool, type: 'external_account', subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    credential_source: { executable: { command: '/usr/bin/false --fake', output_file: join(home, 'cache.json') } } });
  const cases: Record<string, (home: string) => Readonly<{ file: unknown; cache?: string; secrets: readonly string[]; plain?: string }>> = {
    oidc: (home) => ({ file: { ...executable(home), client_id: 'fake-workforce-client-0001', client_secret: 'FAKE-workforce-secret-0000001' },
      cache: response('id_token', 'id_token', 'eyJFAKEcachedIdToken.0000000000000001.sig'),
      secrets: ['eyJFAKEcachedIdToken.0000000000000001.sig', basic('fake-workforce-client-0001', 'FAKE-workforce-secret-0000001')] }),
    saml: (home) => ({ file: executable(home), cache: response('saml2', 'saml_response', 'PHNhbWxGYWtlUmVzcG9uc2UwMDAwMDAwMQ=='),
      secrets: ['PHNhbWxGYWtlUmVzcG9uc2UwMDAwMDAwMQ=='] }),
    unparsable: (home) => ({ file: executable(home), cache: 'FAKE-truncated-cached-response-0001 {', secrets: ['FAKE-truncated-cached-response-0001 {'] }),
    url: () => ({ file: { ...pool, type: 'external_account', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      credential_source: { url: 'http://127.0.0.1:9/token?access_token=FAKE-url-source-token-0001',
        headers: { 'Metadata-Flavor': 'Google', Authorization: 'Bearer fakeUrlSourceToken0000abcd', Accept: 'application/json' } } },
      secrets: ['FAKE-url-source-token-0001', 'fakeUrlSourceToken0000abcd'], plain: 'Accept: application/json and Metadata-Flavor: Google' }),
    authorized_user: () => ({ file: { ...pool, type: 'external_account_authorized_user', client_id: 'fake-external-user-client-01',
      client_secret: 'FAKE-external-user-secret-0001', refresh_token: 'FAKE-external-user-refresh-0001' },
      secrets: [basic('fake-external-user-client-01', 'FAKE-external-user-secret-0001')] }),
  };
  for (const [name, arrange] of Object.entries(cases)) {
    const home = await temporaryDirectory(t);
    const { file, cache, secrets, plain = '' } = arrange(home);
    await writeFiles(home, { [WELL_KNOWN]: file, ...(cache === undefined ? {} : { 'cache.json': cache }) });
    const run = await ambientTurn(t, `fake-project-0001 holds ${secrets.join(' and ')}. ${plain}`, home, { ...VERTEX, GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' });
    assert.ok(run.text.includes(`fake-project-0001 holds ${secrets.map(() => PLACEHOLDER).join(' and ')}. ${plain}`), `${name}: ${run.text.slice(run.text.indexOf('holds'), run.text.indexOf('holds') + 200)}`);
    assert.equal(run.untraced, 1, `${name}: untraced`);
  }
});

test('Vertex: without an ADC file the metadata server is untraced; a configured gcpAuthRefresh is untraced', { timeout: 60_000 }, async (t) => {
  for (const files of [{}, { '.claude/settings.json': { gcpAuthRefresh: '/usr/bin/false --fake-refresh' } }]) {
    const home = await temporaryDirectory(t);
    await writeFiles(home, files);
    const run = await ambientTurn(t, 'nothing secret', home, VERTEX);
    assert.equal(run.untraced, 1);
    assert.equal(run.protection, 'incomplete');
  }
});

test('Foundry with DefaultAzureCredential: a certificate file\'s private key is replaced; the token Entra ID mints is untraced', { timeout: 60_000 }, async (t) => {
  const foundry = { CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_RESOURCE: 'fake-resource', AZURE_TENANT_ID: '00000000-0000-0000-0000-000000000001',
    AZURE_CLIENT_ID: '00000000-0000-0000-0000-000000000002' };
  const home = await temporaryDirectory(t);
  await writeFiles(home, { 'azure/client.pem': `-----BEGIN CERTIFICATE-----\nFAKEcertificateBody0001\n-----END CERTIFICATE-----\n${PRIVATE_KEY}` });
  const run = await ambientTurn(t, `key ${PRIVATE_KEY.trim()} certificate FAKEcertificateBody0001`, home,
    { ...foundry, AZURE_CLIENT_CERTIFICATE_PATH: join(home, 'azure', 'client.pem') });
  assert.ok(!run.text.includes('FAKEpemBodyForTestsOnly') && run.text.includes('certificate FAKEcertificateBody0001'), 'the key is replaced, the public certificate stays');
  assert.equal(run.untraced, 1);
  assert.equal(run.protection, 'incomplete');
  const keyed = await ambientTurn(t, 'nothing secret', home, { ...foundry, ANTHROPIC_FOUNDRY_API_KEY: 'fake-foundry-api-key-0000000001' });
  assert.equal(keyed.untraced, 0, 'a Foundry key replaces the Azure chain');
});

test('Vertex: an impersonation whose source credentials are an external account has every nested source replaced, as the top level\'s', { timeout: 120_000 }, async (t) => {
  const key = '-----BEGIN PRIVATE KEY-----\nFAKEnestedCertificateKey00000000000000000000001\n-----END PRIVATE KEY-----\n';
  const sources: Record<string, (home: string) => Readonly<{ source: unknown; files: Record<string, unknown>; secret: string }>> = {
    file: (home) => ({ source: { file: join(home, 'nested-subject') }, files: { 'nested-subject': 'eyJFAKEnestedSubjectToken.0000000001.sig' },
      secret: 'eyJFAKEnestedSubjectToken.0000000001.sig' }),
    json: (home) => ({ source: { file: join(home, 'nested.json'), format: { type: 'json', subject_token_field_name: 'token' } },
      files: { 'nested.json': { token: 'eyJFAKEnestedJsonToken.00000000001.sig' } }, secret: 'eyJFAKEnestedJsonToken.00000000001.sig' }),
    url: () => ({ source: { url: 'http://127.0.0.1:9/token', headers: { Authorization: 'Bearer fakeNestedUrlToken0000abcd' } }, files: {},
      secret: 'fakeNestedUrlToken0000abcd' }),
    executable: (home) => ({ source: { executable: { command: '/usr/bin/false', output_file: join(home, 'nested-cache.json') } },
      files: { 'nested-cache.json': JSON.stringify({ version: 1, success: true, token_type: 'urn:ietf:params:oauth:token-type:jwt',
        id_token: 'eyJFAKEnestedCachedToken.000000001.sig', expiration_time: 4102444800 }) }, secret: 'eyJFAKEnestedCachedToken.000000001.sig' }),
    certificate: (home) => ({ source: { certificate: { certificate_config_location: join(home, 'nested-certs.json') } },
      files: { 'nested-certs.json': { cert_configs: { workload: { cert_path: join(home, 'nested.crt'), key_path: join(home, 'nested.key') } } },
        'nested.crt': googleFixtureCertificate, 'nested.key': key },
      secret: key.trim() }),
  };
  for (const [name, arrange] of Object.entries(sources)) {
    const home = await temporaryDirectory(t);
    const { source, files, secret } = arrange(home);
    await writeFiles(home, { ...files, [WELL_KNOWN]: { type: 'impersonated_service_account',
      service_account_impersonation_url: 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/fake@fake.iam.gserviceaccount.com:generateAccessToken',
      source_credentials: { type: 'external_account', audience: '//iam.googleapis.com/fake', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
        token_url: 'https://sts.googleapis.com/v1/token', credential_source: source } } });
    const run = await ambientTurn(t, `nested ${secret} (1)`, home, { ...VERTEX, GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' });
    assert.ok(run.text.includes(`nested ${PLACEHOLDER} (1)`), `${name}: ${run.text.slice(run.text.indexOf('nested'), run.text.indexOf('nested') + 160)}`);
  }
});
