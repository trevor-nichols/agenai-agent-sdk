// ------------------------------------------------------------------------------------------------
//                credentialNonString.test.ts - Google credential fields that are not strings, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// google-auth-library sends some non-string fields after JavaScript converts them: `URLSearchParams` in the
// refresh and STS forms, the Basic template, `Headers` and `URL`. Each such value is protected as that
// converted text, with the spellings derived from it. Two consumers take a structure instead: the signer
// passes an object `private_key` to `Sign.sign`, and `Headers` takes an array of pairs. A value the consumer
// never sends, or rejects, stays visible. Fake values only.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';

import { publish } from './support/credentialMatrixHarness.js';

const ordinary = 'release calendar';
const numeric = 1234567890123456;
const otherNumeric = 2345678901234567;
const bracket = (text: string) => `<${text}>`;
const hidden = '<[REDACTED]>';
const account = { type: 'external_account', audience: '//iam.googleapis.com/test', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
const adc = (home: string) => ({ GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') });
const basic = (id: string, secret: string) => Buffer.from(`${id}:${secret}`, 'utf8').toString('base64');
const form = (value: string) => new URLSearchParams([['q', value]]).toString().slice(2);
const escaped = (value: string) => JSON.stringify(value).slice(1, -1);

test('authorized_user / the refresh form converts a numeric token and an array secret', async (t) => {
  const secret = ['test "value" 0001', 'part'];
  const converted = String(secret);
  const inputs = [String(numeric), converted, form(converted), escaped(converted), ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: { 'adc.json': { type: 'authorized_user', client_id: 'test-client-0000', client_secret: secret, refresh_token: numeric } },
  }));
  assert.deepEqual(actual, [hidden, hidden, hidden, hidden, bracket(ordinary)]);
});

test('external_account_authorized_user / a numeric token is form-sent and a numeric secret enters Basic', async (t) => {
  const inputs = [String(numeric), basic('test-client-0000', String(otherNumeric)), String(otherNumeric), ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: {
      'adc.json': { type: 'external_account_authorized_user', client_id: 'test-client-0000', client_secret: otherNumeric, refresh_token: numeric },
    },
  }));
  assert.deepEqual(actual, [hidden, hidden, hidden, bracket(ordinary)]);
});

test('external_account_authorized_user / an absent refresh token teaches nothing, though the handler sends "undefined"', async (t) => {
  const inputs = ['undefined', 'test-value-0001'].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: { 'adc.json': { type: 'external_account_authorized_user', client_id: 'test-client-0000', client_secret: 'test-value-0001' } },
  }));
  assert.deepEqual(actual, [inputs[0], hidden]);
});

for (const [label, clientId, expectBasic] of [['an object', { team: 'test' }, true], ['a non-coercible', { toString: null }, false]] as const) {
  test(`external_account / a numeric secret in Basic beside ${label} ID`, async (t) => {
    const inputs = [basic('[object Object]', String(otherNumeric)), ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: adc(home), homeFiles: {
        'adc.json': { ...account, client_id: clientId, client_secret: otherNumeric, credential_source: { file: join(home, 'subject') } },
        subject: 'test-value-0002',
      },
    }));
    assert.deepEqual(actual, [expectBasic ? hidden : inputs[0], bracket(ordinary)]);
  });
}

test('external_account / the STS form converts a numeric subject-token field', async (t) => {
  const inputs = [String(numeric), ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: {
      'adc.json': { ...account, credential_source: { file: join(home, 'subject.json'), format: { type: 'json', subject_token_field_name: 'token' } } },
      'subject.json': { token: numeric },
    },
  }));
  assert.deepEqual(actual, [hidden, bracket(ordinary)]);
});

for (const [kind, member] of [['jwt', 'id_token'], ['saml2', 'saml_response']] as const) {
  test(`executable cache / the STS form converts a numeric ${member}`, async (t) => {
    const inputs = [String(numeric), ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: { ...adc(home), GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' },
      homeFiles: {
        'adc.json': { ...account, credential_source: { executable: { command: '/usr/bin/false', output_file: join(home, 'response.json') } } },
        'response.json': { version: 1, success: true, token_type: `urn:ietf:params:oauth:token-type:${kind}`, expiration_time: 4102444800, [member]: numeric },
      },
    }));
    assert.deepEqual(actual, [hidden, bracket(ordinary)]);
  });
}

test('URL source / Headers converts a numeric header value', async (t) => {
  const inputs = [String(numeric), ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: {
      'adc.json': { ...account, credential_source: { url: 'http://127.0.0.1:9/token', headers: { 'X-Api-Key': numeric } } },
    },
  }));
  assert.deepEqual(actual, [hidden, bracket(ordinary)]);
});

test('URL source / URL converts an array to the address it requests', async (t) => {
  const actual = await publish(t, [bracket(ordinary)], (home) => ({
    env: adc(home), homeFiles: {
      'adc.json': { ...account, credential_source: { url: [`http://127.0.0.1:9/?x-token=${encodeURIComponent(ordinary)}`] } },
    },
  }));
  assert.deepEqual(actual, [hidden]);
});

test('AWS / a non-string verification URL stops the supplier before it uses the metadata URL', async (t) => {
  const actual = await publish(t, [bracket(ordinary)], (home) => ({
    env: { ...adc(home), AWS_REGION: 'us-east-1' },
    homeFiles: { 'adc.json': { ...account, credential_source: {
      environment_id: 'aws1', regional_cred_verification_url: ['http://127.0.0.1:9'], url: `http://127.0.0.1:9/?x-token=${encodeURIComponent(ordinary)}`,
    } } },
  }));
  assert.deepEqual(actual, [bracket(ordinary)]);
});

test('service account / the signer rejects a numeric private key, so it teaches nothing', async (t) => {
  const actual = await publish(t, [bracket(String(numeric))], (home) => ({
    env: adc(home), homeFiles: { 'adc.json': { type: 'service_account', client_email: 'test@example.com', private_key: numeric } },
  }));
  assert.deepEqual(actual, [bracket(String(numeric))]);
});

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const pkcs8 = rsa.export({ type: 'pkcs8', format: 'pem' }).toString().trim();
const pkcs1 = rsa.export({ type: 'pkcs1', format: 'pem' }).toString().trim();
const rsaJwk = rsa.export({ format: 'jwk' });
const ecJwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
const passphrase = 'test-value-0000-passphrase';
const encrypted = rsa.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }).toString().trim();
const der = rsa.export({ type: 'pkcs8', format: 'der' }).toString('base64');
const keyShapes: readonly [string, unknown, readonly string[], readonly string[]][] = [
  ['a PEM key', { key: pkcs8 }, [pkcs8, pkcs1], []],
  ['an encrypted PEM key and its passphrase', { key: encrypted, passphrase }, [encrypted, passphrase], []],
  ['a base64 DER key', { key: der, format: 'der', type: 'pkcs8', encoding: 'base64' }, [der], []],
  ['a JWK key', { key: rsaJwk, format: 'jwk' }, [rsaJwk.d!, rsaJwk.p!, rsaJwk.qi!], [rsaJwk.n!]],
  ['a bare JWK', ecJwk, [ecJwk.d!], [ecJwk.x!]],
  ['an array, which names no key member', [pkcs8], [], [pkcs8]],
];
for (const [label, privateKey, protectedValues, publicValues] of keyShapes) {
  test(`service account / an object private key: ${label}`, async (t) => {
    const inputs = [...protectedValues, ...publicValues, ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: adc(home), homeFiles: { 'adc.json': { type: 'service_account', client_email: 'test@example.com', private_key: privateKey } },
    }));
    assert.deepEqual(actual, [...protectedValues.map(() => hidden), ...[...publicValues, ordinary].map(bracket)]);
  });
}

const query = `http://127.0.0.1:9/?x-token=${encodeURIComponent(ordinary)}`;
const headerArrays: readonly [string, unknown, boolean][] = [
  ['a string pair', [['X-Api-Key', 'test-value-0000']], true],
  ['a numeric value, which Headers converts', [['X-Api-Key', 12345678901234]], true],
  ['a pair of the wrong length', [['X-Api-Key', 'test-value-0000'], ['X-Other']], false],
  ['an invalid header name', [['X Api Key', 'test-value-0000']], false],
  ['a line break inside the value', [['X-Api-Key', 'test-value-0000\nnext']], false],
  ['an object element, which is not a sequence', [{ 'X-Api-Key': 'test-value-0000' }], false],
];
for (const [label, headers, sent] of headerArrays) {
  test(`URL source / header pairs: ${label}`, async (t) => {
    const value = String((headers as unknown[][])[0]?.[1] ?? 'test-value-0000');
    const inputs = [value === 'test-value-0000\nnext' ? 'test-value-0000' : value, ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: adc(home), homeFiles: { 'adc.json': { ...account, credential_source: { url: query, headers } } },
    }));
    assert.deepEqual(actual, sent ? [hidden, hidden] : inputs);
  });
}
