// ------------------------------------------------------------------------------------------------
//                pemStores.test.ts - A PEM-bearing store yields its private key blocks only (checklist 6)
// ------------------------------------------------------------------------------------------------
// Every store whose file or field is PEM text (Claude's mTLS key, the OTLP exporters' client keys,
// Azure's certificate file, a Google service account's private_key, a certificate config's key file)
// is learned as each private key block, its PKCS#8 form and its PKCS#1 or SEC1 form, never whole: a
// certificate beside a key is public, so a turn that prints the whole file shows the certificate and
// replaces only the key. Fake values only; the RSA and EC keys are generated for the test.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { googleFixtureCertificate } from './support/credentialSources.js';
import { ambientTurn, PLACEHOLDER, VERTEX, writeFiles } from './support/ambientTurns.js';

const key = (body: string) => `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
const CERTIFICATE = `-----BEGIN CERTIFICATE-----\n${['FAKEpublicCertificateLine0001', 'FAKEpublicCertificateLine0002'].join('\n')}\n-----END CERTIFICATE-----\n`;
const PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nFAKEpublicKeyBodyForTests000000000000001\n-----END PUBLIC KEY-----\n';
const FOUNDRY = { CLAUDE_CODE_USE_FOUNDRY: '1', ANTHROPIC_FOUNDRY_RESOURCE: 'fake-resource', AZURE_TENANT_ID: '00000000-0000-0000-0000-000000000001',
  AZURE_CLIENT_ID: '00000000-0000-0000-0000-000000000002' };

/** Each store, given a PEM text holding a certificate, a public key and a private key: the files it reads and the environment naming them. */
const STORES: Readonly<Record<string, (home: string, pem: string) => Readonly<{ files: Record<string, unknown>; env: Record<string, string> }>>> = {
  'Claude\'s mTLS key (CLAUDE_CODE_CLIENT_KEY)': (home, pem) => ({ files: { 'tls/client.pem': pem }, env: { CLAUDE_CODE_CLIENT_KEY: join(home, 'tls', 'client.pem') } }),
  'the OTLP client key (OTEL_EXPORTER_OTLP_CLIENT_KEY)': (home, pem) => ({ files: { 'otel/client.pem': pem },
    env: { OTEL_EXPORTER_OTLP_CLIENT_KEY: join(home, 'otel', 'client.pem') } }),
  'a signal\'s OTLP client key, padded as the gRPC exporter trims it': (home, pem) => ({ files: { 'otel/traces.pem': pem },
    env: { OTEL_EXPORTER_OTLP_TRACES_CLIENT_KEY: `  ${join(home, 'otel', 'traces.pem')}  ` } }),
  'Azure\'s certificate file (AZURE_CLIENT_CERTIFICATE_PATH)': (home, pem) => ({ files: { 'azure/client.pem': pem },
    env: { ...FOUNDRY, AZURE_CLIENT_CERTIFICATE_PATH: join(home, 'azure', 'client.pem') } }),
  'a Google service account\'s private_key': (home, pem) => ({ files: { 'keys/account.json': { type: 'service_account', project_id: 'fake-project-0001',
    private_key_id: 'fake-key-id-0001', private_key: pem, client_email: 'fake-agent@fake-project-0001.iam.gserviceaccount.com' } },
  env: { ...VERTEX, GOOGLE_APPLICATION_CREDENTIALS: join(home, 'keys', 'account.json') } }),
  'a Google certificate config\'s key file': (home, pem) => ({ files: { 'keys/workload.pem': pem, 'keys/workload.crt': googleFixtureCertificate,
    'certs.json': { cert_configs: { workload: { cert_path: join(home, 'keys', 'workload.crt'), key_path: join(home, 'keys', 'workload.pem') } } },
    '.config/gcloud/application_default_credentials.json': { type: 'external_account', audience: '//iam.googleapis.com/fake',
      subject_token_type: 'urn:ietf:params:oauth:token-type:mtls', token_url: 'https://sts.mtls.googleapis.com/v1/token',
      credential_source: { certificate: { certificate_config_location: join(home, 'certs.json') } } } },
  env: VERTEX }),
};

test('every PEM-bearing store yields its private key blocks only: a printed file shows its certificate and public key, its key replaced', {
  timeout: 240_000 }, async (t) => {
  for (const [name, store] of Object.entries(STORES)) {
    const home = await temporaryDirectory(t);
    const body = `FAKE${name.replace(/[^A-Za-z]/gu, '').slice(0, 24)}KeyBody00000000000001`;
    const pem = `${CERTIFICATE}${PUBLIC_KEY}${key(body)}\n`;
    const { files, env } = store(home, pem);
    await writeFiles(home, files);
    const run = await ambientTurn(t, `file ${pem} end`, home, env);
    assert.ok(!run.text.includes(body), `${name}: the private key is never published`);
    const shown = JSON.stringify(`file ${CERTIFICATE}${PUBLIC_KEY}${PLACEHOLDER}\n end`).slice(1, -1);
    assert.ok(run.text.includes(shown), `${name}: ${run.text.slice(run.text.indexOf('file '), run.text.indexOf('file ') + 260)}`);
  }
});

for (const [type, legacy, tool] of [['rsa', 'pkcs1', 'openssl rsa'], ['ec', 'sec1', 'openssl ec']] as const) {
  test(`every PEM-bearing store's ${type.toUpperCase()} key, printed in ${legacy.toUpperCase()} form as \`${tool}\` prints it, publishes no line of it`, {
    timeout: 240_000 }, async (t) => {
    const generated = (type === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' })).privateKey;
    const stored = generated.export({ type: 'pkcs8', format: 'pem' }).toString();
    const printed = generated.export({ type: legacy, format: 'pem' }).toString();
    const lines = printed.split('\n').filter((line) => line.length >= 16 && !line.startsWith('-----'));
    for (const [name, store] of Object.entries(STORES)) {
      const home = await temporaryDirectory(t);
      const { files, env } = store(home, `${CERTIFICATE}${stored}`);
      await writeFiles(home, files);
      const run = await ambientTurn(t, `printed ${printed} end`, home, env);
      assert.deepEqual(lines.filter((line) => run.text.includes(line)), [], `${name}: no line of the ${legacy.toUpperCase()} key is published`);
    }
  });
}

test('a store whose text holds no PEM block at all is learned whole', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { 'otel/client.der': 'FAKE-raw-key-material-without-pem-0001' });
  const run = await ambientTurn(t, 'key FAKE-raw-key-material-without-pem-0001 end', home, { OTEL_EXPORTER_OTLP_CLIENT_KEY: join(home, 'otel', 'client.der') });
  assert.ok(run.text.includes(`key ${PLACEHOLDER} end`), run.text.slice(run.text.indexOf('key '), run.text.indexOf('key ') + 80));
});
