// ------------------------------------------------------------------------------------------------
//                declaredKeyForms.test.ts - A declared private key stays hidden in the forms a tool converting it prints (item 6, review 24 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { streamedItems } from './support/publishedView.js';

const pem = (key: KeyObject, type: 'pkcs1' | 'pkcs8' | 'sec1') => String(key.export({ type, format: 'pem' })).trim();
const rsa = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const ec = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
const declaredGuard = (declared: readonly string[]) =>
  createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), declared);
/** The key's lines between its markers that `text` still shows. */
const shownLines = (key: string, text: string) => key.split('\n').slice(1, -1).filter((line) => text.includes(line));

test('a declared RSA key (PKCS#1) stays hidden as declared and as `openssl rsa -in key.pem` prints it, PKCS#8', () => {
  const key = rsa();
  const guard = declaredGuard([pem(key, 'pkcs1')]);
  assert.equal(guard.redact(pem(key, 'pkcs1')), '[REDACTED]');
  assert.deepEqual(shownLines(pem(key, 'pkcs8'), guard.redact(`$ openssl rsa -in deploy.pem\nwriting RSA key\n${pem(key, 'pkcs8')}\n`)), []);
});

test('a declared EC key (SEC1) stays hidden as `openssl pkey -in key.pem` prints it, PKCS#8, and a PKCS#8 one as SEC1', () => {
  const [sec1Declared, pkcs8Declared] = [ec(), ec()];
  const guard = declaredGuard([pem(sec1Declared, 'sec1'), pem(pkcs8Declared, 'pkcs8')]);
  assert.deepEqual(shownLines(pem(sec1Declared, 'pkcs8'), guard.redact(`$ openssl pkey -in signer.pem\n${pem(sec1Declared, 'pkcs8')}\n`)), []);
  assert.deepEqual(shownLines(pem(pkcs8Declared, 'sec1'), guard.redact(`$ openssl ec -in signer.pem\n${pem(pkcs8Declared, 'sec1')}\n`)), []);
});

test('a declared client bundle (certificate, then key) stays hidden whole and with its key block printed alone; its certificate alone is public', () => {
  const key = pem(ec(), 'pkcs8');
  const certificate = '-----BEGIN CERTIFICATE-----\nMIIBclientcertificate0000\n-----END CERTIFICATE-----';
  const guard = declaredGuard([`${certificate}\n${key}\n`]);
  assert.equal(guard.redact(`${certificate}\n${key}\n`), '[REDACTED]');
  assert.deepEqual(shownLines(key, guard.redact(`$ sed -n '/BEGIN PRIVATE KEY/,/END PRIVATE KEY/p' client.pem\n${key}\n`)), []);
  assert.equal(guard.redact(certificate), certificate);
});

test('a declared RSA key\'s PKCS#8 form, relayed in a turn\'s text, reaches no public output', { timeout: 30_000 }, async () => {
  const key = rsa();
  const text = `The check printed:\n${pem(key, 'pkcs8')}\nRSA key ok`;
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_declaredkey01', ordinal: 0 };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] }, { options: { extraSecretValues: [pem(key, 'pkcs1')] } });
  try {
    const { events, outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Check the deploy key'));
    // A text's last characters can arrive in a delta of their own when they begin a protected value (D56).
    const texts = streamedItems(outputs);
    assert.deepEqual(texts, ['The check printed:\n[REDACTED]RSA key ok'], 'the turn published its text');
    assert.deepEqual(shownLines(pem(key, 'pkcs8'), [JSON.stringify([events, outputs]), ...texts].join('\n')), []);
  } finally {
    await harness.dispose();
  }
});
