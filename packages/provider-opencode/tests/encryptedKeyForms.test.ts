// ------------------------------------------------------------------------------------------------
//                encryptedKeyForms.test.ts - An encrypted private key stays hidden once a tool given its passphrase prints it decrypted (item 6, review 25 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test, { after } from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const PASSPHRASE = 'test-value-0000-key-passphrase';
// The key helper holds nothing of this process open, and Node 22's runner ends a file whose test waits on it alone.
const holding = setInterval(() => undefined, 1_000);
after(() => clearInterval(holding));
const pem = (key: KeyObject, type: 'pkcs1' | 'pkcs8' | 'sec1') => String(key.export({ type, format: 'pem' })).trim();
const encrypted = (key: KeyObject, type: 'pkcs1' | 'pkcs8' | 'sec1') =>
  String(key.export({ type, format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSPHRASE })).trim();
const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const ec = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
/** A guard over `declared`, once output stops waiting for it: an encrypted key opens off the event loop. */
const guardOf = async (declared: readonly string[]) => {
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), declared);
  await guard.refreshed();
  return guard;
};
/** The key's body lines that `text` still shows. */
const shown = (key: string, text: string) => key.split('\n').slice(1, -1).filter((line) => line.length > 16 && text.includes(line));

test('an encrypted PKCS#8 RSA key declared with its passphrase, in either order, stays hidden printed decrypted as PKCS#8 and PKCS#1', async () => {
  const key = rsa();
  for (const declared of [[encrypted(key, 'pkcs8'), PASSPHRASE], [PASSPHRASE, encrypted(key, 'pkcs8')]]) {
    const guard = await guardOf(declared);
    assert.equal(guard.redact(declared.find((value) => value !== PASSPHRASE)!), '[REDACTED]', 'as declared');
    const printed = guard.redact(`$ openssl pkey -in deploy.pem -passin env:DEPLOY_KEY_PASS\n${pem(key, 'pkcs8')}\nwriting RSA key\n${pem(key, 'pkcs1')}\n`);
    assert.deepEqual([...shown(pem(key, 'pkcs8'), printed), ...shown(pem(key, 'pkcs1'), printed)], []);
  }
});

test('a traditional encrypted RSA key (Proc-Type: 4,ENCRYPTED) declared with its passphrase stays hidden printed decrypted', async () => {
  const key = rsa();
  const declared = encrypted(key, 'pkcs1');
  assert.ok(declared.includes('Proc-Type: 4,ENCRYPTED'));
  const printed = (await guardOf([declared, PASSPHRASE])).redact(`${pem(key, 'pkcs8')}\n${pem(key, 'pkcs1')}\n`);
  assert.deepEqual([...shown(pem(key, 'pkcs8'), printed), ...shown(pem(key, 'pkcs1'), printed)], []);
});

test('an encrypted key without its passphrase stays hidden as written, and its decrypted forms are unknown to the set', async () => {
  const key = rsa();
  const declared = encrypted(key, 'pkcs8');
  const guard = await guardOf([declared]);
  assert.equal(guard.redact(declared), '[REDACTED]');
  assert.equal(guard.protects(pem(key, 'pkcs8')), false);
});

test('an encrypted PKCS#8 EC key declared with its passphrase, relayed decrypted (SEC1) in a turn, reaches no public output', { timeout: 30_000 }, async () => {
  const key = ec();
  const text = `$ openssl ec -in signer.pem -passin env:SIGNER_PASS\nread EC key\n${pem(key, 'sec1')}\nok`;
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_encryptedkey1', ordinal: 0 };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] }, { options: { extraSecretValues: [encrypted(key, 'pkcs8'), PASSPHRASE] } });
  try {
    const published = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Check the key')));
    assert.ok(published.includes('read EC key'), 'the turn published its text');
    assert.deepEqual(shown(pem(key, 'sec1'), published), []);
  } finally {
    await harness.dispose();
  }
});

test('a provider\'s encrypted TLS key and its passphrase OpenCode reads (`tls/key`, `tls/passphrase`) stay hidden, the key printed decrypted too', async () => {
  const key = rsa();
  const written = String(key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: PASSPHRASE })).trim();
  const scene = openCodeConfigurationScene({ env: { OPENCODE_CONFIG_CONTENT: '{}' },
    report: openCodeProjectReport({ providers: { corp: { settings: { tls: { key: written, passphrase: PASSPHRASE } } } } }) });
  try {
    const guard = await openCodeGuardAfter(scene, 'spawn');
    // As every output path does, waiting for the key to be opened off the event loop.
    await guard.refreshed();
    assert.equal(guard.redact(`<${written}>`), '<[REDACTED]>');
    assert.equal(guard.redact(`<${PASSPHRASE}>`), '<[REDACTED]>');
    const printed = guard.redact(`$ openssl pkey -in tls.pem -passin pass:...\n${pem(key, 'pkcs8')}\n$ openssl rsa -traditional ...\n${pem(key, 'pkcs1')}\n`);
    assert.deepEqual([...shown(pem(key, 'pkcs8'), printed), ...shown(pem(key, 'pkcs1'), printed)], []);
  } finally {
    scene.dispose();
  }
});
