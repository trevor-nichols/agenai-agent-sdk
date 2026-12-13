import assert from 'node:assert/strict';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import fs, { symlinkSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test, { describe } from 'node:test';

import { keyedTurn } from './support/ambientTurns.js';
import { publish } from './support/credentialMatrixHarness.js';
import { googleFixtureCertificate, type CredentialMatrixScenario } from './support/credentialSources.js';
import { temporaryDirectory } from './support/harness.js';

const ordinary = 'release calendar';
const secret = 'test-value-0000';
const known = 'test-value-0001';
const bracket = (text: string) => `<${text}>`;
const hidden = '<[REDACTED]>';
const probes = [ordinary, secret, known].map(bracket);
const account = { type: 'external_account', audience: '//iam.googleapis.com/test', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
const adc = (home: string) => ({ GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') });
const tokenType = (kind: string) => `urn:ietf:params:oauth:token-type:${kind}`;
const basic = (id: string, secret: string) => Buffer.from(`${id}:${secret}`, 'utf8').toString('base64');
const form = (value: string) => new URLSearchParams([['q', value]]).toString().slice(2);
const escaped = (value: string) => JSON.stringify(value).slice(1, -1);

describe('native credential consumer matrix', { concurrency: 4 }, () => {
  const awsCases: readonly [string, Record<string, unknown>, Record<string, string>, boolean][] = [
    ['source URL', {}, { AWS_REGION: 'us-east-1' }, true],
    ['snake case programmatic supplier', { aws_security_credentials_supplier: {} }, { AWS_REGION: 'us-east-1' }, false],
    ['camel case programmatic supplier', { awsSecurityCredentialsSupplier: {} }, { AWS_REGION: 'us-east-1' }, false],
    ['no region or region URL', {}, {}, false],
    ['environment credentials', {}, { AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: known, AWS_SECRET_ACCESS_KEY: secret }, false],
  ];
  for (const [name, options, env, usesUrl] of awsCases) {
    test(`AWS supplier validates before using the metadata URL / ${name}`, async (t) => {
      const [text] = await publish(t, [probes[0]!], (home) => ({
        env: { ...adc(home), ...env },
        homeFiles: { 'adc.json': { ...account, ...options, credential_source: {
          environment_id: 'aws1', regional_cred_verification_url: 'http://127.0.0.1:9',
          url: `http://127.0.0.1:9/?x-token=${encodeURIComponent(ordinary)}`,
        } } },
      }));
      assert.equal(text, usesUrl ? hidden : probes[0]);
    });
  }

  const response = { version: 1, success: true, token_type: tokenType('jwt'), expiration_time: 4102444800, id_token: secret, saml_response: ordinary };
  const cached = [
    { name: 'JWT selects id_token', expected: [probes[0], hidden, probes[2]] },
    { name: 'OIDC selects id_token', update: { token_type: tokenType('id_token') }, expected: [probes[0], hidden, probes[2]] },
    { name: 'SAML selects saml_response', update: { token_type: tokenType('saml2'), id_token: ordinary, saml_response: known }, expected: [probes[0], probes[1], hidden] },
    { name: 'failure has no subject token', update: { success: false, code: 'test-code-0000', message: 'test-message-0000' }, expected: probes },
    { name: 'missing version rejects the response', update: { version: undefined }, expected: probes },
    { name: 'newer version rejects the response', update: { version: 2 }, expected: probes },
    { name: 'missing success rejects the response', update: { success: undefined }, expected: probes },
    { name: 'unknown token type rejects the response', update: { token_type: tokenType('unknown') }, expected: probes },
    { name: 'expired response is bypassed', update: { expiration_time: 1 }, expected: probes },
    { name: 'missing expiry rejects the response', update: { expiration_time: undefined }, expected: probes },
    { name: 'unparseable command', command: '"', expected: probes },
    { name: 'quoted command', command: '"/usr/bin/false"', expected: [probes[0], hidden, probes[2]] },
    { name: 'out-of-range timeout', timeout: 4999, expected: probes },
    { name: 'coercible timeout', timeout: '5000', expected: [probes[0], hidden, probes[2]] },
    { name: 'execution is disabled', enabled: '0', expected: probes },
  ];
  for (const row of cached) {
    test(`executable cache / ${row.name}`, async (t) => {
      const actual = await publish(t, probes, (home) => ({
        env: { ...adc(home), GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: row.enabled ?? '1' },
        homeFiles: { 'adc.json': { ...account, credential_source: { executable: {
          command: row.command ?? '/usr/bin/false', timeout_millis: row.timeout, output_file: join(home, 'response.json'),
        } } }, 'response.json': { ...response, ...row.update } },
      }));
      assert.deepEqual(actual, row.expected);
    });
  }

  describe('certificate file order', { concurrency: false }, () => {
    for (const state of ['missing', 'malformed', 'valid PEM', 'valid DER', 'symlinked config']) {
      test(`certificate supplier gates the key read / ${state}`, async (t) => {
        let keyPath: string;
        let opens = 0;
        const open = fs.promises.open;
        const observed = t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
          if (args[0] === keyPath) opens += 1;
          return open(...args);
        });
        syncBuiltinESMExports();
        t.after(() => { observed.mock.restore(); syncBuiltinESMExports(); });
        const actual = await publish(t, probes, (home) => {
          keyPath = join(home, 'fixture.key');
          const certificate = state === 'malformed' ? 'ordinary malformed certificate'
            : state === 'valid DER' ? new X509Certificate(googleFixtureCertificate).raw : googleFixtureCertificate;
          const configLocation = join(home, state === 'symlinked config' ? 'config-link.json' : 'config.json');
          if (state === 'symlinked config') symlinkSync('config.json', configLocation);
          return {
            env: adc(home),
            homeFiles: {
              'adc.json': { ...account, credential_source: { certificate: { certificate_config_location: configLocation } } },
              'config.json': { cert_configs: { workload: { cert_path: join(home, 'fixture.crt'), key_path: keyPath } } },
              ...(state === 'missing' ? {} : { 'fixture.crt': certificate }),
              'fixture.key': ordinary,
            },
          };
        });
        const valid = state.startsWith('valid');
        assert.deepEqual(actual, valid ? [hidden, ...probes.slice(1)] : probes);
        assert.equal(opens > 0, valid, 'the key path is only opened after the certificate validates');
      });
    }
  });

  const headers = ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_HEADERS',
    'OTEL_EXPORTER_OTLP_METRICS_HEADERS', 'OTEL_EXPORTER_OTLP_TRACES_HEADERS'];
  for (const header of headers) {
    for (const first of ['X-Team', 'X%2DTeam']) {
      test(`${header} / exact repeated name after ${first}`, async (t) => {
        const actual = await publish(t, probes, () => ({ env: { [header]: `${first}=${ordinary},X-Team=${secret}` } }));
        const rawKeepsFirst = header === headers[0] && first !== 'X-Team';
        assert.deepEqual(actual, [rawKeepsFirst ? hidden : probes[0], hidden, probes[2]]);
      });
    }
  }

  for (const ending of ['X-Team', 'X-Team=']) {
    test(`global OTLP / final ${ending} with an empty value`, async (t) => {
      // This value is valid in Claude's raw map and cannot enter the percent-decoded map.
      const rawOnly = 'test-value-0000%FF;v=1';
      const inputs = [bracket(rawOnly), bracket(known)];
      const actual = await publish(t, inputs, () => ({
        env: { OTEL_EXPORTER_OTLP_HEADERS: `X-Team=${rawOnly},X-Team-2=${known},${ending}` },
      }));
      assert.deepEqual(actual, [ending.endsWith('=') ? inputs[0] : hidden, hidden]);
    });
  }

  test('global OTLP consumes a raw value with its entire property suffix', async (t) => {
    const actual = await publish(t, [bracket(`${secret};v=1=2`), bracket(secret), '<v=1=2>'],
      () => ({ env: { OTEL_EXPORTER_OTLP_HEADERS: `X-Team=${secret};v=1=2` } }));
    assert.deepEqual(actual, [hidden, hidden, '<v=1=2>']);
  });

  for (const suffix of ['', ';v=1']) {
    test(`global OTLP / the raw spelling keeps the decoded scheme’s token accounting ${suffix}`, async (t) => {
      const wire = encodeURIComponent('SCRAM-SHA-256 keyId=xx');
      const schemePrefix = 'Memo=SCRAM-SHA-256%20';
      const inputs = [bracket(wire + suffix), schemePrefix];
      const actual = await publish(t, inputs, () => ({ env: { OTEL_EXPORTER_OTLP_HEADERS: `Authorization=${wire}${suffix}` } }));
      assert.deepEqual(actual, [hidden, schemePrefix]);
    });
  }

  for (const type of ['external_account', 'external_account_authorized_user'] as const) {
    for (const clientId of ['', '  test-client-0000  ']) {
      test(`${type} / Basic with ${clientId ? 'padded' : 'empty'} ID`, async (t) => {
        const value = '  test-value-0000/foo bar  ';
        const inputs = [...new Set([basic(clientId, value), basic(clientId.trim(), value.trim()), basic(clientId, value.trim())])].map(bracket);
        const actual = await publish(t, inputs, (home) => ({
          env: adc(home), homeFiles: {
            'adc.json': { ...account, type, client_id: clientId, client_secret: value, refresh_token: known, credential_source: { file: join(home, 'subject') } },
            subject: known,
          },
        }));
        assert.deepEqual(actual, clientId || type === 'external_account_authorized_user' ? [hidden, ...inputs.slice(1)] : inputs);
      });
    }
    for (const [label, clientId] of [['absent', undefined], ['numeric', 1234]] as const) {
      test(`${type} / Basic interpolates the ${label} ID`, async (t) => {
        const inputs = [basic(String(clientId), secret), ordinary].map(bracket);
        const actual = await publish(t, inputs, (home) => ({
          env: adc(home), homeFiles: {
            'adc.json': { ...account, type, client_id: clientId, client_secret: secret, refresh_token: known, credential_source: { file: join(home, 'subject') } },
            subject: known,
          },
        }));
        assert.deepEqual(actual, clientId || type === 'external_account_authorized_user' ? [hidden, inputs[1]] : inputs);
      });
    }
  }

  for (const [route, encode] of [['url-password', encodeURIComponent], ['form-query', form],
    ['signal-baggage', encodeURIComponent], ['declared-json', escaped]] as const) {
    for (const padding of ['ascii', 'unicode']) {
      test(`${route} / exact derived spelling with ${padding} padding`, async (t) => {
        const interior = 'test-value-0000/"word"+part';
        const pad = padding === 'ascii' ? '\t' : '\u00a0';
        const value = pad + interior + pad;
        const inputs = [encode(value), encode(interior), interior].map(bracket);
        const actual = await publish(t, inputs, (): CredentialMatrixScenario => {
          if (route === 'declared-json') return { options: { extraSecretValues: [value] } };
          if (route === 'signal-baggage') return { env: { OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Team=${encode(value)}` } };
          return { env: { HTTPS_PROXY: route === 'url-password' ? `http://u:${encode(value)}@127.0.0.1:9/` : `http://127.0.0.1:9/?x-token=${encode(value)}` } };
        });
        // JSON leaves NBSP padding literal. Its exact spelling still matches the first probe whole.
        assert.deepEqual(actual, [hidden, inputs[1], hidden]);
      });
    }
  }

  for (const type of ['authorized_user', 'external_account_authorized_user']) {
    for (const padding of ['  ', '\t\u00a0']) {
      test(`${type} / form-encodes the exact refresh token with ${padding.startsWith(' ') ? 'spaces' : 'mixed padding'}`, async (t) => {
        const value = padding + 'test-value-0000/foo bar' + padding;
        const clientSecret = '  test-value-0001/+part  ';
        const body = new URLSearchParams([['refresh_token', value], ['grant_type', 'refresh_token']]).toString();
        const inputs = [form(value), form(value.trim()), value.trim(), form(clientSecret), form(clientSecret.trim()), body].map(bracket);
        const actual = await publish(t, inputs, (home) => ({
          env: adc(home), homeFiles: { 'adc.json': {
            type, client_id: 'test-client-0000', client_secret: clientSecret, refresh_token: value,
          } },
        }));
        assert.deepEqual(actual, [hidden, inputs[1], hidden, type === 'authorized_user' ? hidden : inputs[3], inputs[4],
          '<refresh_token=[REDACTED]&grant_type=refresh_token>']);
      });
    }
  }

});

test('a rejected ADC document supplies neither a whole-file value nor another store’s written spelling', async (t) => {
  const value = 'test-value-0000/path';
  const spelling = 'test-value-0000\\u002fpath';
  const rejected = `{"type":"authorized_user","client_id":"test-client-0000","client_secret":"${spelling}","refresh_token":"test-invalid-refresh-0000"}\ntrailing text`;
  const inputs = [rejected, spelling, value].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home),
    homeFiles: {
      'adc.json': rejected,
      '.config/gcloud/application_default_credentials.json': {
        type: 'authorized_user', client_id: 'test-client-0000', client_secret: value, refresh_token: known,
      },
    },
  }));
  assert.deepEqual(actual, [inputs[0], inputs[1], hidden]);
});

for (const rejectedCache of [
  { version: 1, token_type: tokenType('unknown') },
  { version: { toString: null }, token_type: tokenType('jwt') },
]) {
  test('a rejected executable cache leaves the document visible and a separate store protected / ' + JSON.stringify(rejectedCache), async (t) => {
    const rejected = JSON.stringify({ ...rejectedCache, success: true, expiration_time: 4102444800, id_token: secret });
    const inputs = [rejected, secret, known].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: { ...adc(home), GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES: '1' },
      homeFiles: {
        'adc.json': { ...account, credential_source: { executable: { command: '/usr/bin/false', output_file: join(home, 'response') } } },
        response: rejected,
        '.config/gcloud/application_default_credentials.json': {
          type: 'authorized_user', client_id: 'test-client-0000', client_secret: known, refresh_token: 'test-value-0002',
        },
      },
    }));
    assert.deepEqual(actual, [inputs[0], inputs[1], hidden]);
  });
}

test('the opened key preserves the exact exported PEM threshold when settling public output', async (t) => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const passphrase = 'test-value-0000-passphrase';
  const exact = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }).toString();
  assert.equal(exact.length % 2, 1);
  const home = await temporaryDirectory(t);
  for (const cut of [Math.floor(exact.length / 2), Math.ceil(exact.length / 2)]) {
    const pending = 'Memo=' + exact.slice(0, cut);
    const input = `Exact<${exact}> Read<${exact.trim()}> JSON<${escaped(exact)}> ${pending}`;
    const run = await keyedTurn(t, input, home, {}, { extraSecretValues: [encrypted, passphrase] });
    const outputs = JSON.parse(run.text) as { event?: { type: string; payload: { streamKind?: string; delta?: string } } }[];
    const actual = outputs.flatMap(({ event }) => event?.type === 'content.delta' && event.payload.streamKind === 'assistant_text' ? [event.payload.delta] : []).join('');
    const expectedTail = cut * 2 >= exact.length ? 'Memo=[REDACTED]' : pending;
    assert.equal(actual, `Exact${hidden} Read${hidden} JSON${hidden} ${expectedTail}`);
  }
});
