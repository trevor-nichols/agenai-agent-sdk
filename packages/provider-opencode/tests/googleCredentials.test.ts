// ------------------------------------------------------------------------------------------------
//                googleCredentials.test.ts - Every credential Google's application default credentials hold, learned whole (item 6, D59)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { CREDENTIAL_FIXTURE_CERTIFICATE } from './support/credentialSourceFixtures.js';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

/** The whole value replaced, never a part of it. */
const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';
const AMBIENT = { status: 'incomplete', reasons: ['ambient_credentials_untraced'] };
const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });

/** OpenCode 2.2.5's `GET /api/provider`: OpenAI, and Vertex with `settings` when it is a provider OpenCode can use. */
const providers = (vertex?: Readonly<Record<string, unknown>>) => ({ data: [
  { id: 'openai', integrationID: 'openai', name: 'OpenAI', activation: 'auto', package: '@opencode/ai/providers/openai/responses', settings: {} },
  ...(vertex ? [{ id: 'google-vertex', integrationID: 'google-vertex', name: 'Google Vertex', activation: 'enabled',
    package: '@opencode/ai/providers/google-vertex/gemini', settings: vertex }] : []),
] });
const PROJECT = { project: 'corp-project', location: 'global' };

async function guarded(input: Readonly<{ files: Readonly<Record<string, string>>; env?: Readonly<Record<string, string>>; vertex?: Readonly<Record<string, unknown>> }>) {
  const scene = openCodeConfigurationScene({ files: input.files, report, providers: providers(input.vertex),
    // The recording names a key file outside the scene; each case says where its own is.
    env: { OPENCODE_CONFIG_CONTENT: '{}', GOOGLE_APPLICATION_CREDENTIALS: '', ...input.env } });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}

const ADC = JSON.stringify({ type: 'authorized_user', client_id: 'client.apps', client_secret: 'literal-adc-secret-0000', refresh_token: 'literal-adc-refresh-0000' });

test('every place the Vertex loader finds a credential file is read at once, each file\'s secrets protected, nested and external ones included', async () => {
  const guard = await guarded({ env: { CLOUDSDK_CONFIG: '~/gcloud-alt', GOOGLE_APPLICATION_CREDENTIALS: 'impersonated.json' }, files: {
    'home/.config/gcloud/application_default_credentials.json': ADC,
    'home/gcloud-alt/application_default_credentials.json': JSON.stringify({ type: 'service_account', client_email: 'sa@corp.iam',
      private_key: '-----BEGIN PRIVATE KEY-----\nliteral-sa-key-0000\n-----END PRIVATE KEY-----\n' }),
    'proj/impersonated.json': JSON.stringify({ type: 'impersonated_service_account',
      service_account_impersonation_url: 'http://127.0.0.1:1/serviceAccounts/fixture:generateAccessToken',
      source_credentials: { type: 'authorized_user', client_id: 'fake',
      client_secret: 'literal-source-secret-0000', refresh_token: 'literal-source-refresh-0000' } }),
  } });
  for (const value of ['literal-adc-secret-0000', 'literal-adc-refresh-0000', '-----BEGIN PRIVATE KEY-----\nliteral-sa-key-0000\n-----END PRIVATE KEY-----',
    'literal-source-secret-0000', 'literal-source-refresh-0000']) assert.equal(hidden(guard, value), true, value);
  const external = await guarded({ env: { GOOGLE_APPLICATION_CREDENTIALS: 'external.json' }, files: {
    'proj/external.json': JSON.stringify({ type: 'external_account', audience: 'fixture-audience', credential_source: { file: 'subject.json', format: { type: 'json', subject_token_field_name: 'id_token' } } }),
    'proj/subject.json': JSON.stringify({ id_token: 'literal-subject-token-0000' }) } });
  assert.equal(hidden(external, 'literal-subject-token-0000'), true);
});

test('a JSON subject-token file sends its named field, so the field is learned and the file\'s JSON is not; snake or camel case, as the '
  + 'bundled library reads the source; a text file sends its text', async () => {
  const subject = '{"access_token":"test-value-0000-json-subject-token"}';
  for (const source of [{ file: 'subject.json', format: { type: 'json', subject_token_field_name: 'access_token' } },
    { file: 'subject.json', format: { type: 'json', subjectTokenFieldName: 'access_token' } }]) {
    const guard = await guarded({ files: { [ADC_PATH]: JSON.stringify({ type: 'external_account', audience: 'fixture-audience', credential_source: source }), 'proj/subject.json': subject } });
    assert.equal(hidden(guard, 'test-value-0000-json-subject-token'), true, JSON.stringify(source));
    assert.equal(guard.redact('{"access_token":'), '{"access_token":');
  }
  const token = 'test-value-0000-text-subject-token';
  const fileText = token + '\n';
  const text = await guarded({ files: { [ADC_PATH]: JSON.stringify({ type: 'external_account', audience: 'fixture-audience', credentialSource: { file: 'subject.txt' } }),
    'proj/subject.txt': fileText } });
  assert.equal(hidden(text, fileText), true);
  assert.equal(text.redact(`<${token}>`), '<[REDACTED]>');
  assert.equal(text.redact(`Show ${token}`), 'Show [REDACTED]');
});

test('review 17\'s google-adc case: a Vertex route with a configured key, or an access token, or no Vertex provider at all, still has the '
  + 'credential file\'s secrets protected', async () => {
  const files = { 'home/.config/gcloud/application_default_credentials.json': ADC };
  for (const vertex of [{ ...PROJECT, apiKey: 'literal-vertex-key-0000' }, { ...PROJECT, accessToken: 'literal-vertex-token-0000' }, undefined]) {
    const guard = await guarded({ files, ...(vertex ? { vertex } : {}) });
    for (const value of ['literal-adc-secret-0000', 'literal-adc-refresh-0000']) assert.equal(hidden(guard, value), true, `${value} ${JSON.stringify(vertex)}`);
  }
});

const X509 = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-x509-private-key-0000\n-----END PRIVATE KEY-----\n';
const externalSource = (credentialSource: Readonly<Record<string, unknown>>) => ({ type: 'external_account', audience: 'audience',
  subject_token_type: 'urn:ietf:params:oauth:token-type:mtls', token_url: 'https://sts.mtls.googleapis.com/v1/token', credential_source: credentialSource });
const external = (credentialSource: Readonly<Record<string, unknown>>) => JSON.stringify(externalSource(credentialSource));
/** An impersonated account `levels` deep over `source`, as `fromImpersonatedJSON` builds each level's source with `fromJSON`. */
const impersonated = (source: Readonly<Record<string, unknown>>, levels = 1): Readonly<Record<string, unknown>> => levels === 0 ? source
  : impersonated({ type: 'impersonated_service_account', service_account_impersonation_url: 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/sa@corp.iam:generateAccessToken',
    source_credentials: source }, levels - 1);
const CERTIFICATE_CONFIG = JSON.stringify({ cert_configs: { workload: { cert_path: 'cert.pem', key_path: 'key.pem' } } });
const ADC_PATH = 'home/.config/gcloud/application_default_credentials.json';

test('review 18\'s X.509 source: the private key a certificate configuration names is protected wherever google-auth-library finds '
  + 'the configuration, with no Vertex provider too: gcloud\'s default, a source\'s own location, GOOGLE_API_CERTIFICATE_CONFIG', async () => {
  const cases: readonly (readonly [Readonly<Record<string, string>>, Readonly<Record<string, string>>])[] = [
    [{ [ADC_PATH]: external({ certificate: { use_default_certificate_config: true } }), 'home/.config/gcloud/certificate_config.json': CERTIFICATE_CONFIG }, {}],
    [{ [ADC_PATH]: external({ certificate: { certificate_config_location: 'certs/config.json' } }), 'proj/certs/config.json': CERTIFICATE_CONFIG }, {}],
    [{ 'proj/env-config.json': CERTIFICATE_CONFIG }, { GOOGLE_API_CERTIFICATE_CONFIG: 'env-config.json' }],
  ];
  for (const [files, env] of cases) {
    const guard = await guarded({ files: { ...files, 'proj/cert.pem': CREDENTIAL_FIXTURE_CERTIFICATE, 'proj/key.pem': X509 }, env });
    assert.equal(guard.redact(`cat key.pem\n${X509}`), 'cat key.pem\n[REDACTED]', JSON.stringify(env));
  }
});

test('Codex check 1: a certificate configuration\'s key_path holding more than the key (a certificate block before it, or PKCS#12 '
  + 'output with "Bag Attributes") gives the key block the TLS stack extracts, never the whole file: the certificate prints as it is (the '
  + 'PEM ruling)', async () => {
  const certificate = '-----BEGIN CERTIFICATE-----\nliteral-workload-cert-0000\n-----END CERTIFICATE-----\n';
  for (const combined of [`${certificate}${X509}`, `Bag Attributes\n    localKeyID: 01 00 00 00\nKey Attributes: <No Attributes>\n${X509}`]) {
    const guard = await guarded({ files: { [ADC_PATH]: external({ certificate: { certificate_config_location: 'certs/config.json' } }),
      'proj/certs/config.json': CERTIFICATE_CONFIG, 'proj/cert.pem': CREDENTIAL_FIXTURE_CERTIFICATE, 'proj/key.pem': combined } });
    assert.equal(guard.redact(`cat key.pem\n${X509.trim()}`), 'cat key.pem\n[REDACTED]', combined);
    assert.equal(guard.redact(combined), combined.replace(X509.trim(), '[REDACTED]'), combined);
    assert.equal(guard.redact(certificate), certificate);
  }
});

test('an executable source\'s cached response (output_file) and a URL source\'s secret headers are protected; a configuration header '
  + 'stays ordinary', async () => {
  const response = (field: string) => JSON.stringify({ version: 1, success: true,
    token_type: 'urn:ietf:params:oauth:token-type:' + (field === 'id_token' ? 'id_token' : 'saml2'),
    [field]: `test-value-0000-cached-${field}`, expiration_time: 9_999_999_999 });
  for (const field of ['id_token', 'saml_response']) {
    const guard = await guarded({ files: { [ADC_PATH]: external({ executable: { command: '/usr/local/bin/token', output_file: 'cache.json' } }),
      'proj/cache.json': response(field) }, env: { GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' } });
    assert.equal(hidden(guard, `test-value-0000-cached-${field}`), true, field);
  }
  const url = await guarded({ files: { [ADC_PATH]: external({ url: 'http://127.0.0.1:4/token', headers: { Authorization: 'Bearer test-value-0000-url-source-token',
    'X-Api-Key': 'test-value-0000-url-header-key', 'Content-Type': 'application/x-www-form-urlencoded' } }) } });
  for (const value of ['test-value-0000-url-source-token', 'test-value-0000-url-header-key']) assert.equal(hidden(url, value), true, value);
  assert.equal(url.redact('application/x-www-form-urlencoded'), 'application/x-www-form-urlencoded');
});

/** Review 19's nested sources: an impersonated account's external source, each kind the library reads, and the files it names. */
const NESTED: readonly (readonly [string, Readonly<Record<string, unknown>>, Readonly<Record<string, string>>, readonly string[]])[] = [
  ['a subject-token file', { file: 'subject-token.txt' }, { 'proj/subject-token.txt': 'test-value-0000-nested-subject-token\n' },
    ['test-value-0000-nested-subject-token\n', 'test-value-0000-nested-subject-token']],
  ['a URL source\'s Authorization header', { url: 'http://127.0.0.1:4/token', headers: { Authorization: 'Bearer test-value-0000-nested-url-token' } }, {},
    ['test-value-0000-nested-url-token']],
  ['an executable\'s cached id_token', { executable: { command: '/usr/local/bin/token', output_file: 'cache.json' } },
    { 'proj/cache.json': JSON.stringify({ version: 1, success: true, token_type: 'urn:ietf:params:oauth:token-type:id_token', id_token: 'test-value-0000-nested-id-token', expiration_time: 9_999_999_999 }) },
    ['test-value-0000-nested-id-token']],
  ['a certificate configuration\'s key', { certificate: { certificate_config_location: 'certs/nested.json' } },
    { 'proj/certs/nested.json': CERTIFICATE_CONFIG, 'proj/cert.pem': CREDENTIAL_FIXTURE_CERTIFICATE, 'proj/key.pem': X509 }, [X509.trim()]],
];

for (const [kind, source, files, secrets] of NESTED) {
  test(`review 19's nested source, ${kind}: each source_credentials level is read as the top level is, two levels down too`, async () => {
    for (const levels of [1, 2]) {
      const guard = await guarded({ files: { [ADC_PATH]: JSON.stringify(impersonated(externalSource(source), levels)), ...files },
        env: { GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' } });
      for (const value of secrets) assert.equal(hidden(guard, value), true, `${levels}: ${value}`);
    }
  });
}

test('a source nested deeper than the reader follows is untraced; one level shallower is read whole', async () => {
  const chain = (levels: number) => ({ [ADC_PATH]: JSON.stringify(impersonated(externalSource({ file: 'subject-token.txt' }), levels)),
    'proj/subject-token.txt': 'test-value-0000-deep-subject-token' });
  const read = await guarded({ files: chain(7) });
  assert.equal(hidden(read, 'test-value-0000-deep-subject-token'), true);
  assert.deepEqual(read.protection(), { status: 'complete' });
  assert.deepEqual((await guarded({ files: chain(8) })).protection(), AMBIENT);
});

test('the access token Google derives, from a file or the metadata server, is untraced only once OpenCode can use a Vertex provider', async () => {
  const files = { 'home/.config/gcloud/application_default_credentials.json': ADC };
  assert.deepEqual((await guarded({ files })).protection(), { status: 'complete' });
  assert.deepEqual((await guarded({ files, vertex: PROJECT })).protection(), AMBIENT);
  assert.deepEqual((await guarded({ files: {}, vertex: PROJECT })).protection(), AMBIENT);
});
