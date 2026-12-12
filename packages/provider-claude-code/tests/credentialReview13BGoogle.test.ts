// Review 13 B: Google external-account consumer parity, through the public driver. Fake values only.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { publish } from './support/credentialMatrixHarness.js';

const ordinary = 'release calendar';
const bracket = (text: string) => `<${text}>`;
const hidden = '<[REDACTED]>';
const account = { type: 'external_account', audience: '//iam.googleapis.com/test', subject_token_type: 'urn:ietf:params:oauth:token-type:saml2' };
const adc = (home: string) => ({ GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') });
const basic = (id: string, secret: string) => Buffer.from(`${id}:${secret}`, 'utf8').toString('base64');
// The STS exchange sends `new URLSearchParams({..., subject_token, ...})`: this is the subject token's spelling in that body.
const form = (value: string) => new URLSearchParams([['q', value]]).toString().slice(2);

const saml = 'test-value-0000+saml/assertion==';
const clientSecret = 'test-value-0001-secret';
const subject = 'test-value-0002-subject';
const header = 'test-value-0003-header';

// --- 1. The subject token's STS form-body spelling --------------------------------------------------------------
const subjectSources = {
  'text file': (home: string) => ({ 'adc.json': { ...account, credential_source: { file: join(home, 'subject') } }, subject: saml }),
  'json file field': (home: string) => ({
    'adc.json': { ...account, credential_source: { file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: 'token' } } },
    'subject.json': { token: saml },
  }),
  'executable cache saml_response': (home: string) => ({
    'adc.json': { ...account, credential_source: { executable: { command: '/usr/bin/false', output_file: join(home, 'response.json') } } },
    'response.json': { version: 1, success: true, token_type: 'urn:ietf:params:oauth:token-type:saml2', expiration_time: 4102444800, saml_response: saml },
  }),
} as const;
for (const [name, files] of Object.entries(subjectSources)) {
  test(`STS form body / ${name}: the subject token's form spelling`, async (t) => {
    const body = new URLSearchParams([['grant_type', 'urn:ietf:params:oauth:grant-type:token-exchange'], ['subject_token', saml]]).toString();
    const inputs = [saml, form(saml), body, ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: { ...adc(home), GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' }, homeFiles: files(home),
    }));
    assert.deepEqual(actual, [hidden, hidden, `<grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange&subject_token=[REDACTED]>`, bracket(ordinary)]);
  });
}

// --- 2. A non-string subject_token_field_name: google-auth requires only a truthy name -----------------------------
for (const fieldName of ['5', 5, true, ['token']] as const) {
  test(`identity pool / JSON file source with subject_token_field_name ${JSON.stringify(fieldName)}`, async (t) => {
    const key = String(fieldName);
    const inputs = [clientSecret, basic('test-client-0000', clientSecret), subject, ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: adc(home), homeFiles: {
        'adc.json': { ...account, client_id: 'test-client-0000', client_secret: clientSecret,
          credential_source: { file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: fieldName } } },
        'subject.json': { [key]: subject },
      },
    }));
    assert.deepEqual(actual, [hidden, hidden, hidden, bracket(ordinary)]);
  });
}
test('identity pool / URL source with a numeric subject_token_field_name keeps its header and the client secret', async (t) => {
  const inputs = [header, clientSecret, ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: {
      'adc.json': { ...account, client_id: 'test-client-0000', client_secret: clientSecret,
        credential_source: { url: 'http://127.0.0.1:9/token', headers: { 'X-Api-Key': header }, format: { type: 'json', subject_token_field_name: 5 } } },
    },
  }));
  assert.deepEqual(actual, [hidden, hidden, bracket(ordinary)]);
});

// --- 4. An impersonation URL that fromImpersonatedJSON's RegExp.exec converts (its `.length > 256` check sees 1) ------
const refresh = 'test-value-0004-refresh';
const impersonation = 'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/test@example.invalid:generateAccessToken';
for (const [label, url] of [['string', impersonation], ['one-element array', [impersonation]]] as const) {
  test(`impersonated service account / ${label} service_account_impersonation_url keeps its source credentials`, async (t) => {
    const inputs = [refresh, clientSecret, ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: adc(home), homeFiles: {
        'adc.json': { type: 'impersonated_service_account', service_account_impersonation_url: url,
          source_credentials: { type: 'authorized_user', client_id: 'test-client-0000', client_secret: clientSecret, refresh_token: refresh } },
      },
    }));
    assert.deepEqual(actual, [hidden, hidden, bracket(ordinary)]);
  });
}

// --- 3. A cloud_resource_manager_url that new URL() converts -------------------------------------------------------
for (const [label, url] of [['string', 'https://cloudresourcemanager.example.invalid/v1/projects/'],
  ['one-element array', ['https://cloudresourcemanager.example.invalid/v1/projects/']]] as const) {
  test(`external account / ${label} cloud_resource_manager_url`, async (t) => {
    const inputs = [clientSecret, basic('test-client-0000', clientSecret), subject, ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: adc(home), homeFiles: {
        'adc.json': { ...account, client_id: 'test-client-0000', client_secret: clientSecret, cloud_resource_manager_url: url,
          credential_source: { file: join(home, 'subject') } },
        subject,
      },
    }));
    assert.deepEqual(actual, [hidden, hidden, hidden, bracket(ordinary)]);
  });
}
