import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';

import type { TestCredentialSource } from './support/credentialSourceContract.js';
import { credentialMatrixFixture } from './support/credentialSources.js';
import { publish } from './support/credentialMatrixHarness.js';

const masked = '<[REDACTED]>';
const token = 'test-value-0000x';

function fixture(source: TestCredentialSource, value: string, home: string) {
  const setup = credentialMatrixFixture(source, {
    key: 'X-Auth-Token', value, submitted: value, json: JSON.stringify(value).slice(1, -1), percent: encodeURIComponent(value), form: 'decoded',
  }, home)!;
  return source === 'claude.mtlsKey' ? { ...setup, homeFiles: { field: value } } : setup;
}

const fileTokens = ['aws.webIdentityTokenFile', 'aws.containerAuthorizationTokenFile', 'azure.federatedTokenFile',
  'google.subjectToken.text', 'google.cachedResponse.text'] as const;
const pemFiles = ['claude.mtlsKey', 'google.certificateKey', 'azure.certificateKey', 'otel.clientKey'] as const;
const pem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trimEnd();

for (const source of ['google.subjectToken.text', 'google.refreshToken', 'AWS_SESSION_TOKEN', 'ANTHROPIC_AUTH_TOKEN',
  'option.apiKey', 'option.extraSecretValues', 'settings.env', 'OTEL_EXPORTER_OTLP_HEADERS'] as const) {
  for (const [name, value, probes, expected] of [
    ['exact floor', 'test000\n', ['<test000\n>', '<test000>', 'Memo=tes', 'Memo=test'], [masked, masked, 'Memo=tes', 'Memo=[REDACTED]']],
    ['padded whole and prefix', `       ${token}       `, [`<${token}>`, 'Memo=test-val', 'Memo=test-value-0000'],
      [masked, 'Memo=test-val', 'Memo=[REDACTED]']],
    ['formats and whitespace', `\u200b\u0085\u3000${token}\ufeff\u2060`, [`<${token}>`], [masked]],
    ['blank', ' \u200b\u0085\ufeff\t\n', ['< \u200b\u0085\ufeff\t\n>', '< \\t\\n>'], ['< \u200b\u0085\ufeff\t\n>', '< \\t\\n>']],
    ['format-only', '\u200b'.repeat(10), [`<${'\u200b'.repeat(10)}>`], [`<${'\u200b'.repeat(10)}>`]],
    ['public scheme', ' \u200bNegotiate\u0085\n', ['Show Negotiate here.', '< \u200bNegotiate\u0085\n>'],
      ['Show Negotiate here.', '< \u200bNegotiate\u0085\n>']],
  ] as const) {
    test(`readings / ${source} / ${name}`, async (t) => {
      assert.deepEqual(await publish(t, probes, (home) => fixture(source, value, home)), expected);
    });
  }
}

for (const source of [...fileTokens, ...pemFiles, 'anthropic.identityTokenFile', 'claude.ingressTokenFile', 'claude.runnerKeyFile', 'claude.remoteTokenFile',
  'aws.profile.aws_secret_access_key', 'aws.profile.aws_session_token'] as const) {
  for (const [name, ending] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']] as const) {
    test(`readings / ${source} / final ${name}`, async (t) => {
      const key = (pemFiles as readonly string[]).includes(source);
      const stem = key ? pem : `  ${token}`;
      const exact = stem + ending;
      const nativeTrims = !key && !(fileTokens as readonly string[]).includes(source);
      const probes = [`<${exact}>`, `<${stem}>`, `<${stem.trim()}>`];
      const expected = nativeTrims ? [`<  [REDACTED]${ending}>`, '<  [REDACTED]>', masked] : [masked, masked, masked];
      if (!key && !nativeTrims) {
        probes.push('Memo=  test-va', 'Memo=  test-valu', 'Memo=test-val', 'Memo=test-value');
        expected.push('Memo=  test-va', 'Memo=[REDACTED]', 'Memo=test-val', 'Memo=[REDACTED]');
      }
      assert.deepEqual(await publish(t, probes, (home) => {
        const setup = fixture(source, exact, home);
        if (!source.startsWith('aws.profile.')) return setup;
        return { ...setup, homeFiles: { '.aws/credentials': `[matrix]\n${source.split('.').at(-1)} = ${exact}` } };
      }), expected);
    });
  }
}

test('readings / native item order survives a first delta held until settlement', async (t) => {
  const values = ['test0000', 'Second item has ordinary text.', '<test0000\n>', 'Fourth item has ordinary text.'];
  assert.deepEqual(await publish(t, values, (home) => fixture('google.subjectToken.text', 'test0000\n', home)),
    ['[REDACTED]', values[1], masked, values[3]]);
});

for (const name of ['', ' ', '\ufeff', '\u00a0']) {
  test(`custom headers discard an empty trimmed name (${JSON.stringify(name)})`, async (t) => {
    const prose = 'The release calendar is ready.';
    const complete = `${name}: release calendar\r\nX-Auth-Token: ${token}`;
    assert.deepEqual(await publish(t, [prose, `<${token}>`], () => ({ env: { ANTHROPIC_CUSTOM_HEADERS: complete } })), [prose, masked]);
  });
}

for (const delimiter of ['\r', '\u2028', '\u2029']) {
  test(`custom header parser keeps interior ${JSON.stringify(delimiter)} within its line`, async (t) => {
    const value = `test-value${delimiter}0000`;
    assert.deepEqual(await publish(t, [`<${value}>`, '<test-value>'], () => ({
      env: { ANTHROPIC_CUSTOM_HEADERS: `X-Auth-Token: ${value}\r\nX-Region: test-region` },
    })), [masked, '<test-value>']);
  });
}

test('Google rejects malformed JSON and selects a nonempty field name exactly as written', async (t) => {
  const consumed = 'test-selected-0000';
  const malformed = 'test-invalid-json-0000';
  assert.deepEqual(await publish(t, [`<${consumed}>`, `<${malformed}>`, `<${token}>`], (home) => {
    const account = (file: string, field: string) => ({
      type: 'external_account', audience: '//iam.googleapis.com/test',
      credential_source: { file: join(home, file), format: { type: 'json', subject_token_field_name: field } },
    });
    return {
      env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') },
      homeFiles: {
        'adc.json': account('chosen', ' '),
        '.config/gcloud/application_default_credentials.json': account('broken', 'token'),
        chosen: { ' ': consumed, token },
        broken: malformed,
      },
    };
  }), [masked, `<${malformed}>`, `<${token}>`]);
});

test('Google’s UTF-8 text reader supplies the replacement character for a malformed byte', async (t) => {
  const decoded = 'test-value-�0000';
  assert.deepEqual(await publish(t, [`<${decoded}>`, '<test-value-0000>'], (home) => {
    const setup = fixture('google.subjectToken.text', decoded, home);
    return { ...setup, homeFiles: { ...setup.homeFiles,
      field: Buffer.concat([Buffer.from('test-value-'), Buffer.of(0xff), Buffer.from('0000')]) } };
  }), [masked, '<test-value-0000>']);
});

test('a query value admitted at its exact length retains its admitted whole readings', async (t) => {
  assert.deepEqual(await publish(t, ['<test000>', '<test000%0A>', 'Memo=test'], () => ({
    env: { HTTPS_PROXY: 'http://127.0.0.1:9/?x-token=test000%0A' },
  })), [masked, masked, 'Memo=[REDACTED]']);
});

for (const type of ['authorized_user', 'external_account'] as const) {
  test(`Google does not follow a file that the ${type} loader ignores or rejects`, async (t) => {
    const ignored = 'test-ignored-file-0000';
    const rejectedUrl = 'test-rejected-url-0000';
    const refresh = 'test-user-refresh-0000';
    let blockedPath: string;
    const open = fs.promises.open;
    let reads = 0;
    const observe = t.mock.method(fs.promises, 'open', (...args: Parameters<typeof open>) => {
      if (args[0] === blockedPath) reads += 1;
      return open(...args);
    });
    syncBuiltinESMExports();
    t.after(() => { observe.mock.restore(); syncBuiltinESMExports(); });
    const actual = await publish(t, [`<${ignored}>`, `<${rejectedUrl}>`, `<${refresh}>`], (home) => {
      blockedPath = join(home, 'stray');
      const source = type === 'authorized_user' ? { file: blockedPath }
        : { file: blockedPath, url: `http://127.0.0.1:9/?access_token=${rejectedUrl}` };
      const fields = type === 'authorized_user'
        ? { client_id: 'test-client-id', client_secret: 'test-client-secret-0000', refresh_token: refresh }
        : { audience: '//iam.googleapis.com/test', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
      return { env: { GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') }, homeFiles: {
        'adc.json': { type, ...fields, credential_source: source }, stray: ignored,
      } };
    });
    assert.deepEqual({ actual, reads }, { actual: [`<${ignored}>`, `<${rejectedUrl}>`, type === 'authorized_user' ? masked : `<${refresh}>`], reads: 0 });
  });
}
