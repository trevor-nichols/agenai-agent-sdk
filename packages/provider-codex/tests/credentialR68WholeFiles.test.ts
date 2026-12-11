import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { CODEX_GKE_CREDENTIAL_BUNDLE } from '../src/node/googleCredentials.js';
import { CREDENTIAL_MATRIX_ROUTES } from './support/credentialSourceFixtures.js';
import { publishedMessageBatch } from './support/credentialReferenceSources.js';
import { codexFixtureHostPath } from './support/hostInputs.js';
import { layers } from './support/redactedLayerReplay.js';

const wholeFileKeys = new Set([
  'azureFederatedToken', 'openaiIdentityToken', 'awsTokenFile', 'googleSubjectText', 'googleSubjectJson',
  'gcloudAccessToken', 'googlePrivateKey', 'otlpPrivateKey',
]);
const writeJson = (text: string) => JSON.stringify(text).slice(1, -1);

for (const route of CREDENTIAL_MATRIX_ROUTES.filter(({ key }) => wholeFileKeys.has(key))) {
  test(`whole-file echo / ${route.label} / LF, CRLF and CR`, async (t) => {
    const observed = [];
    const oracle = [];
    for (const ending of ['\n', '\r\n', '\r']) {
      const body = route.wrapper?.('test-value-0000-fake-private-block') ?? 'test-value-0000a';
      const exact = body + ending;
      const fixture = await route.build(t, { text: exact, name: '', render: writeJson, wire: (text) => text });
      const messages = ['<' + exact + '>', '<' + body + '>', ['<' + body, ending + '>']];
      const expected = route.label === 'AWS container token file'
        ? ['<' + exact + '>', '<' + body + '>', '<' + exact + '>']
        : ['<[REDACTED]>', '<[REDACTED]>', '<[REDACTED]>'];
      observed.push(await publishedMessageBatch(fixture.config, fixture.env, messages, fixture.origins, fixture.extra));
      oracle.push(expected);
    }
    assert.deepEqual(observed, oracle);
  });
}

test('whole-file echo / access-token file named by gcloud installation properties', async (t) => {
  for (const ending of ['\n', '\r\n', '\r']) {
    const body = 'test-value-0000a';
    const exact = body + ending;
    const home = await layers(t, { 'fixture-sdk/bin/gcloud': '', 'fixture-sdk/properties': '', 'token.txt': exact });
    await writeFile(join(home, 'fixture-sdk/properties'), '[auth]\naccess_token_file=' + join(home, 'token.txt'));
    const env = { HOME: home, CODEX_HOME: join(home, '.codex'), PATH: join(home, 'fixture-sdk/bin') };
    assert.deepEqual(await publishedMessageBatch({ model_provider: 'gcp' }, env, [
      '<' + exact + '>', '<' + body + '>', ['<' + body, ending + '>'],
    ]), ['<[REDACTED]>', '<[REDACTED]>', '<[REDACTED]>'], JSON.stringify(ending));
  }
});

test('PEM bundle learns its private block while the adjoining public certificate stays visible', async (t) => {
  const route = CREDENTIAL_MATRIX_ROUTES.find(({ key }) => key === 'googlePrivateKey')!;
  const key = route.wrapper!('test-value-0000-fake-private-block');
  const cert = '-----BEGIN CERTIFICATE-----\npublic-fixture\n-----END CERTIFICATE-----';
  const exact = key + '\r\n' + cert + '\r\n';
  const fixture = await route.build(t, { text: exact, name: '', render: (text) => text, wire: (text) => text });
  assert.deepEqual(await publishedMessageBatch(fixture.config, fixture.env, ['<' + exact + '>']),
    ['<[REDACTED]' + cert + '\r\n>']);
});

const certificateLocations = ['gcloud default', 'context-aware variable', 'external account', 'GKE fallback'] as const;
for (const location of certificateLocations) {
  test(`whole-file PEM echo / ${location}`, async (t) => {
    const home = await layers(t, {});
    const file = location === 'GKE fallback' ? codexFixtureHostPath(CODEX_GKE_CREDENTIAL_BUNDLE)! : join(home, 'key.pem');
    await mkdir(dirname(file), { recursive: true });
    if (location === 'GKE fallback') t.after(() => rm(file, { force: true }));
    const config = location === 'gcloud default' ? join(home, '.config/gcloud/certificate_config.json') : join(home, 'certificate-config.json');
    const env: Record<string, string> = { HOME: home, CODEX_HOME: join(home, '.codex') };
    const certificate = '-----BEGIN CERTIFICATE-----test-value-0000-public-----END CERTIFICATE-----\n';
    if (location !== 'GKE fallback') {
      await writeFile(join(home, 'public.pem'), certificate);
      await mkdir(dirname(config), { recursive: true });
      await writeFile(config, JSON.stringify({ cert_configs: { workload: { cert_path: join(home, 'public.pem'), key_path: file } } }));
    }
    if (location === 'context-aware variable') env.CLOUDSDK_CONTEXT_AWARE_CERTIFICATE_CONFIG_FILE_PATH = config;
    if (location === 'external account') {
      const account = join(home, 'account.json');
      await writeFile(account, JSON.stringify({
        type: 'external_account', credential_source: { certificate: { certificate_config_location: config } },
      }));
      env.GOOGLE_APPLICATION_CREDENTIALS = account;
    }
    const body = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-fake-private-block\n-----END PRIVATE KEY-----';
    const published: (readonly string[])[] = [];
    for (const ending of ['\n', '\r\n', '\r']) {
      await writeFile(file, (location === 'GKE fallback' ? certificate : '') + body + ending);
      published.push(await publishedMessageBatch({}, env, ['<' + body + ending + '>', '<' + body + '>']));
    }
    assert.deepEqual(published, Array.from({ length: 3 }, () => ['<[REDACTED]>', '<[REDACTED]>']));
  });
}

for (const exporter of ['exporter', 'trace_exporter', 'metrics_exporter']) {
  test(`whole-file PEM echo / ${exporter} OTLP gRPC`, async (t) => {
    const home = await layers(t, {});
    const file = join(home, 'key.pem');
    const config = { otel: { [exporter]: { 'otlp-grpc': { tls: { 'client-private-key': file } } } } };
    const env = { HOME: home, CODEX_HOME: join(home, '.codex') };
    const body = '-----BEGIN PRIVATE KEY-----\ntest-value-0000-fake-private-block\n-----END PRIVATE KEY-----';
    const published: (readonly string[])[] = [];
    for (const ending of ['\n', '\r\n', '\r']) {
      await writeFile(file, body + ending);
      published.push(await publishedMessageBatch(config, env, ['<' + body + ending + '>', '<' + body + '>']));
    }
    assert.deepEqual(published, Array.from({ length: 3 }, () => ['<[REDACTED]>', '<[REDACTED]>']));
  });
}
