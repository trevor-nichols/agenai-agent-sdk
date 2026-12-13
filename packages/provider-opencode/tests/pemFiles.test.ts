// ------------------------------------------------------------------------------------------------
//                pemFiles.test.ts - A PEM file gives its private keys and their derived forms, never its certificates (item 6, the PEM ruling)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';

const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });
const hidden = (guard: { redact: (text: string) => string }, value: string) => guard.redact(`<${value}>`) === '<[REDACTED]>';

test('a combined file names its key for a TLS stack: printing its certificate alone shows it, and its key is hidden as written and as '
  + 'a tool converting it prints it (PKCS#8 and SEC1); printing the whole file shows the certificate and hides the key', async () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pkcs8 = String(privateKey.export({ type: 'pkcs8', format: 'pem' })).trim();
  const sec1 = String(privateKey.export({ type: 'sec1', format: 'pem' })).trim();
  // A certificate at a real one's length, most of the file, as review 21's 964 of 1,219 characters with an EC key.
  const cert = `-----BEGIN CERTIFICATE-----\n${randomBytes(660).toString('base64').match(/.{1,64}/gu)!.join('\n')}\n-----END CERTIFICATE-----`;
  const combined = `${cert}\n${sec1}\n`;
  assert.ok(cert.length * 2 > combined.length, 'the certificate is most of the file');
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', CLAUDE_CODE_CLIENT_KEY: 'client.pem' },
    files: { 'proj/client.pem': combined } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact(`$ openssl x509 -in client.pem\n${cert}\n`), `$ openssl x509 -in client.pem\n${cert}\n`);
    assert.equal(hidden(guard, sec1), true, 'as written');
    assert.equal(hidden(guard, pkcs8), true, 'as `openssl pkey` prints it');
    assert.equal(guard.redact(`$ cat client.pem\n${combined}`), `$ cat client.pem\n${cert}\n[REDACTED]`);
  } finally {
    scene.dispose();
  }
});

test('a PKCS#8 key file gives the form a tool converting it prints too: an EC key\'s SEC1, an RSA key\'s PKCS#1', async () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const pem = (key: typeof ec, type: 'pkcs8' | 'sec1' | 'pkcs1') => String(key.export({ type, format: 'pem' })).trim();
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', CLAUDE_CODE_CLIENT_KEY: 'ec.pem',
    OTEL_EXPORTER_OTLP_CLIENT_KEY: 'rsa.pem' }, files: { 'proj/ec.pem': `${pem(ec, 'pkcs8')}\n`, 'proj/rsa.pem': `${pem(rsa, 'pkcs8')}\n` } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(hidden(guard, pem(ec, 'sec1')), true, 'as `openssl ec` prints it');
    assert.equal(hidden(guard, pem(rsa, 'pkcs1')), true, 'as `openssl rsa -traditional` prints it');
  } finally {
    scene.dispose();
  }
});

test('a PEM file of certificates and a public key gives nothing to protect; an encrypted key gives its block alone', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pub = String(publicKey.export({ type: 'spki', format: 'pem' })).trim();
  const encrypted = String(privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'test-passphrase' })).trim();
  const cert = `-----BEGIN CERTIFICATE-----\n${randomBytes(48).toString('base64')}\n-----END CERTIFICATE-----`;
  const scene = openCodeConfigurationScene({ report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', CLAUDE_CODE_CLIENT_KEY: 'client.pem',
    OTEL_EXPORTER_OTLP_CLIENT_KEY: 'otel.pem' }, files: { 'proj/client.pem': `${cert}\n${pub}\n`, 'proj/otel.pem': `${encrypted}\n` } });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    assert.equal(guard.redact(`${cert}\n${pub}\n`), `${cert}\n${pub}\n`);
    assert.equal(hidden(guard, encrypted), true);
  } finally {
    scene.dispose();
  }
});
