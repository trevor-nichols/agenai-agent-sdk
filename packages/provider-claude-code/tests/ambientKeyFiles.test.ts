// ------------------------------------------------------------------------------------------------
//                ambientKeyFiles.test.ts - Credential fields that name a key file, read as their library reads them (checklist 6)
// ------------------------------------------------------------------------------------------------
// A field whose value is a path is a credential when the file it names holds one. Claude Code's own
// mTLS key (CLAUDE_CODE_CLIENT_KEY, on every route) and a Google external account's certificate key
// (the config its credential source names, then that config's key_path) are read as their readers read
// them, and the key is replaced wherever a turn echoes it; a file the reader would refuse, and a source
// the library would reject, teach nothing. Fake values only.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';

import { googleFixtureCertificate } from './support/credentialSources.js';
import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, assistantText, keyedTurn, PLACEHOLDER, VERTEX, writeFiles } from './support/ambientTurns.js';
import { withSlowSettings } from './support/learning.js';

const key = (body: string) => `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nFAKEpublicCertificateBody00000000000000000000001\n-----END CERTIFICATE-----\n';

test('Claude\'s mTLS key is read on every route as its key block; an incomplete PEM file teaches nothing; the certificate stays', {
  timeout: 120_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [body, broken] = ['FAKEmtlsClientKeyBodyForTests000000000000000000001', 'FAKEincompleteKeyBodyForTests0000000000000000001'];
  // A whole key block, then a last block left open: Claude refuses the file, so even its whole key is never loaded.
  const incomplete = `${key('FAKErefusedFileKeyBodyForTests00000000000000001')}-----BEGIN CERTIFICATE-----\n${broken}\n`;
  await writeFiles(home, { 'tls/client.key': key(body), 'tls/client.crt': CERTIFICATE, 'tls/broken.key': incomplete });
  const text = `key ${key(body)} certificate FAKEpublicCertificateBody00000000000000000000001`;
  const env = { CLAUDE_CODE_CLIENT_KEY: ` ${join(home, 'tls', 'client.key')} `, CLAUDE_CODE_CLIENT_CERT: join(home, 'tls', 'client.crt') };
  const run = await ambientTurn(t, text, home, env);
  assert.ok(!run.text.includes(body), 'the key is never published');
  assert.ok(run.text.includes('certificate FAKEpublicCertificateBody00000000000000000000001'), 'the certificate is public');
  assert.equal(run.untraced, 0, 'a key file is traced');
  const refused = await ambientTurn(t, `key ${incomplete}`, home, { CLAUDE_CODE_CLIENT_KEY: join(home, 'tls', 'broken.key') });
  assert.ok(refused.text.includes(JSON.stringify(`key ${incomplete}`).slice(1, -1)), 'Claude ignores a file whose last PEM block is incomplete, so it stays ordinary text');
});

test('Vertex: an external account\'s certificate source has the key file each config it may use names replaced, while rejected sources leave text visible', {
  timeout: 120_000 }, async (t) => {
  const body = 'FAKEworkloadCertificateKeyBody000000000000000000001';
  const account = (source: unknown) => ({ type: 'external_account', audience: '//iam.googleapis.com/fake', subject_token_type: 'urn:ietf:params:oauth:token-type:mtls',
    token_url: 'https://sts.mtls.googleapis.com/v1/token', credential_source: source });
  const cases: readonly (readonly [string, (home: string) => unknown, Record<string, string>, boolean])[] = [
    ['a config location', (home) => ({ certificate: { certificate_config_location: join(home, 'cert', 'config.json') } }), {}, false],
    ['the default config under CLOUDSDK_CONFIG', () => ({ certificate: { use_default_certificate_config: true } }), { CLOUDSDK_CONFIG: 'GCLOUD' }, false],
    ['GOOGLE_API_CERTIFICATE_CONFIG', () => ({ certificate: { use_default_certificate_config: true } }), { GOOGLE_API_CERTIFICATE_CONFIG: 'CONFIG' }, false],
    // The library rejects these configurations before opening either source.
    ['both the default and a location', (home) => ({ certificate: { use_default_certificate_config: true, certificate_config_location: join(home, 'cert', 'config.json') } }), {}, true],
    ['a certificate beside a file', (home) => ({ file: join(home, 'subject.txt'), certificate: { certificate_config_location: join(home, 'cert', 'config.json') } }), {}, true],
  ];
  for (const [name, source, variables, rejected] of cases) {
    const home = await temporaryDirectory(t);
    const config = { cert_configs: { workload: { cert_path: join(home, 'cert', 'workload.crt'), key_path: join(home, 'cert', 'workload.key') } } };
    await writeFiles(home, { 'cert/config.json': config, 'gcloud/certificate_config.json': config, 'cert/workload.crt': googleFixtureCertificate,
      'cert/workload.key': key(body), 'subject.txt': 'fake-subject-token-01', '.config/gcloud/application_default_credentials.json': account(source(home)) });
    const env = Object.fromEntries(Object.entries(variables).map(([variable, value]) => [variable,
      value === 'GCLOUD' ? join(home, 'gcloud') : join(home, 'cert', 'config.json')]));
    const run = await ambientTurn(t, `key ${key(body)} subject fake-subject-token-01`, home, { ...VERTEX, ...env });
    assert.equal(run.text.includes(body), rejected, `${name}: key visibility follows the certificate source admission`);
    assert.ok(run.text.includes('subject fake-subject-token-01'), `${name}: no subject token file is selected`);
    assert.equal(run.untraced, 1, `${name}: Google's STS mints the token`);
  }
});

test('Vertex: an external account written in camelCase is read as the library reads it', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const [subject, secret] = ['eyJFAKEcamelSubject.000000000000000001.sig', 'FAKE-camel-client-secret-000001'];
  await writeFiles(home, { 'subject.txt': subject, '.config/gcloud/application_default_credentials.json': { type: 'external_account',
    audience: '//iam.googleapis.com/fake', subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt', clientId: 'fake-client', clientSecret: secret,
    credentialSource: { file: join(home, 'subject.txt') } } });
  const run = await ambientTurn(t, `subject ${subject} secret ${secret}`, home, VERTEX);
  assert.ok(run.text.includes(`subject ${PLACEHOLDER} secret ${PLACEHOLDER}`), run.text.slice(run.text.indexOf('subject '), run.text.indexOf('subject ') + 120));
});

/** A throwaway key, generated for the test: its PKCS#1 block as `openssl pkcs12 -nodes` writes it, and the PKCS#8 form TLS uses. */
function generated() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 1024 });
  const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString().trim();
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trim();
  const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'fake-key-passphrase-0001' }).toString();
  const encryptedTraditional = privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'fake-key-passphrase-0001' }).toString();
  const bag = `Bag Attributes\n    localKeyID: 01 02 03 04\n    friendlyName: fake\nKey Attributes: <No Attributes>\n${pkcs1}\nBag Attributes\n    localKeyID: 01 02 03 04\n`
    + `subject=CN = fake\nissuer=CN = fake\n${CERTIFICATE}`;
  return { pkcs1, pkcs8, encrypted, encryptedTraditional, bag, body: pkcs8.split('\n')[3]! };
}

test('a stalled policy drop-in cannot keep an encrypted client key queued across sessions', { timeout: 30_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const { encrypted, pkcs8, pkcs1, body } = generated();
  await writeFiles(home, { 'keys/client.pem': encrypted });
  await withSlowSettings(join(home, 'policy/managed-settings.d/slow.json'), async () => {
    const run = await keyedTurn(t, `decrypted ${pkcs8} rsa ${pkcs1} end`, home, {
      CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy'),
      CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'fake-key-passphrase-0001',
    }, { limits: { credentialReadMs: 300 } }, {
      // The version probe must not be able to unlock this key before the session starts.
      attempts: 3, settingsEnv: { CLAUDE_CODE_CLIENT_KEY: join(home, 'keys/client.pem') },
    });
    assert.ok(!run.text.includes(body));
    assert.equal(assistantText(run.text), `decrypted ${PLACEHOLDER} rsa ${PLACEHOLDER} end`);
  });
});

test('a key file holding more than the key yields the key block and the PKCS#8 form a library uses; an encrypted key with its passphrase too', {
  timeout: 120_000 }, async (t) => {
  const { pkcs1, pkcs8, encrypted, encryptedTraditional, bag, body } = generated();
  const echoed = `block ${pkcs1} pkcs8 ${pkcs8} end`;
  const expected = `block ${PLACEHOLDER} pkcs8 ${PLACEHOLDER} end`;
  const runs: Record<string, (home: string) => Promise<Readonly<{ env: Record<string, string>; text: string; expected: string }>>> = {
    'mTLS, a PKCS#12 export': async (home) => {
      await writeFiles(home, { 'keys/client.pem': bag });
      return { env: { CLAUDE_CODE_CLIENT_KEY: join(home, 'keys', 'client.pem') }, text: echoed, expected };
    },
    // Decrypted as `openssl pkey -passin` prints it (PKCS#8) and as `openssl rsa -passin` does (PKCS#1).
    ...Object.fromEntries(([['PKCS#8', encrypted], ['traditional', encryptedTraditional]] as const).map(([form, file]) => [
      `mTLS, an encrypted ${form} key with its passphrase`, async (home: string) => {
        await writeFiles(home, { 'keys/client.pem': file });
        return { env: { CLAUDE_CODE_CLIENT_KEY: join(home, 'keys', 'client.pem'), CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: 'fake-key-passphrase-0001' },
          text: `decrypted ${pkcs8} rsa ${pkcs1} end`, expected: `decrypted ${PLACEHOLDER} rsa ${PLACEHOLDER} end` };
      }])),
    'Google, a certificate config\'s key_path': async (home) => {
      await writeFiles(home, { 'keys/workload.pem': bag, 'keys/workload.crt': googleFixtureCertificate, 'certs.json': { cert_configs: { workload: { cert_path: join(home, 'keys', 'workload.crt'), key_path: join(home, 'keys', 'workload.pem') } } },
        '.config/gcloud/application_default_credentials.json': { type: 'external_account', audience: '//iam.googleapis.com/fake', subject_token_type: 'urn:ietf:params:oauth:token-type:mtls',
          token_url: 'https://sts.mtls.googleapis.com/v1/token', credential_source: { certificate: { certificate_config_location: join(home, 'certs.json') } } } });
      return { env: VERTEX, text: echoed, expected };
    },
  };
  for (const [name, arrange] of Object.entries(runs)) {
    const home = await temporaryDirectory(t);
    const { env, text, expected: wanted } = await arrange(home);
    // An encrypted key is opened in the background (keyUnlocking.ts): a turn once nothing is still being opened.
    const run = await keyedTurn(t, text, home, env);
    assert.ok(!run.text.includes(body), `${name}: no piece of the key is published`);
    assert.ok(run.text.includes(wanted), `${name}: ${run.text.slice(run.text.indexOf(wanted.slice(0, 6)), run.text.indexOf(wanted.slice(0, 6)) + 120)}`);
  }
});
