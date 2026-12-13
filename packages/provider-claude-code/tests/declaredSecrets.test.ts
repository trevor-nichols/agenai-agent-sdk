// ------------------------------------------------------------------------------------------------
//                declaredSecrets.test.ts - A declared secret is protected whole and in every form derived from it (checklist 6)
// ------------------------------------------------------------------------------------------------
// `extraSecretValues` names values the application declares secret. A declared private key reaches
// output in other encodings than the one declared: `openssl pkey` prints its PKCS#8 form, `openssl rsa`
// and `openssl ec` its PKCS#1 or SEC1 form, and a bundle's blocks are printed one by one. Each is
// protected. A public scheme word by itself stays visible. An encrypted key is protected decrypted when
// its passphrase is protected too, and every protected value as JSON writes it. Keys are generated for
// the test.

import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test from 'node:test';

import { temporaryDirectory } from './support/harness.js';
import { ambientTurn, keyedTurn, PLACEHOLDER } from './support/ambientTurns.js';

const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nFAKEdeclaredBundleCertificate0001\nFAKEdeclaredBundleCertificate0002\n-----END CERTIFICATE-----\n';

/** A PEM text's body lines, any of which published would show the key. */
const lines = (pem: string) => pem.split('\n').filter((line) => line.length >= 16 && !line.startsWith('-----'));

const KEYS: readonly (readonly [string, KeyObject, 'pkcs1' | 'sec1'])[] = [
  ['RSA', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey, 'pkcs1'],
  ['EC', generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey, 'sec1'],
];

test('declared public scheme words stay visible beside credentials of any length', async (t) => {
  const input = 'said Concealed then Bearer beside <test-key> done';
  const declared = await ambientTurn(t, input, await temporaryDirectory(t), {}, {},
    { extraSecretValues: ['Concealed', 'Bearer', 'test-key'] });
  assert.ok(declared.text.includes(JSON.stringify('said Concealed then Bearer beside <[REDACTED]> done')), declared.text);
  const keyed = await ambientTurn(t, 'said Negotiate done', await temporaryDirectory(t), {}, {}, { credentials: { apiKey: 'Negotiate' } });
  assert.ok(keyed.text.includes(JSON.stringify('said Negotiate done')), keyed.text);
});

test('a declared private key is protected in every form a tool prints it: PKCS#8, PKCS#1 or SEC1, and each block of a declared bundle', {
  timeout: 120_000 }, async (t) => {
  for (const [name, key, traditional] of KEYS) {
    const pkcs8 = key.export({ type: 'pkcs8', format: 'pem' }).toString();
    const legacy = key.export({ type: traditional, format: 'pem' }).toString();
    for (const [declared, printed] of [[pkcs8, legacy], [legacy, pkcs8], [`${CERTIFICATE}${pkcs8}`, `${pkcs8}then ${CERTIFICATE}`]] as const) {
      const home = await temporaryDirectory(t);
      const run = await ambientTurn(t, `printed ${printed} end`, home, {}, {}, { extraSecretValues: [declared] });
      const shown = lines(printed).filter((line) => run.text.includes(line));
      assert.deepEqual(shown, [], `${name}: declared ${declared.split('\n')[0]}, printed ${printed.split('\n')[0]}`);
    }
  }
});

test('a declared encrypted key whose passphrase is protected too is protected decrypted, as `openssl pkey -passin` and `openssl rsa -passin` print it', {
  timeout: 120_000 }, async (t) => {
  const passphrase = 'fake-declared-passphrase-0001';
  for (const [name, key, traditional] of KEYS) {
    const encrypted = key.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }).toString();
    const printed = `${key.export({ type: 'pkcs8', format: 'pem' }).toString()}${key.export({ type: traditional, format: 'pem' }).toString()}`;
    for (const [where, env, declared] of [['declared', {}, [encrypted, passphrase]], ['in CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
      { CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: passphrase }, [encrypted]]] as const) {
      const home = await temporaryDirectory(t);
      // Opened in the background (keyUnlocking.ts): a turn once nothing is still being opened.
      const run = await keyedTurn(t, `printed ${printed} end`, home, env, { extraSecretValues: [...declared] });
      assert.deepEqual(lines(printed).filter((line) => run.text.includes(line)), [], `${name}, the passphrase ${where}`);
    }
  }
});

test('a protected value holding characters JSON escapes is protected as JSON writes it too, whatever its source', { timeout: 120_000 }, async (t) => {
  const pkcs8 = KEYS[0]![1].export({ type: 'pkcs8', format: 'pem' }).toString();
  const declared = await ambientTurn(t, `config {"key": ${JSON.stringify(pkcs8)}} end`, await temporaryDirectory(t), {}, {}, { extraSecretValues: [pkcs8] });
  assert.deepEqual(lines(pkcs8).filter((line) => declared.text.includes(line)), [], 'a declared PEM key in a JSON file');
  const token = 'fake-auth"token\\with-0000-escapes';
  const fromEnvironment = await ambientTurn(t, `config {"token": ${JSON.stringify(token)}} end`, await temporaryDirectory(t), { ANTHROPIC_AUTH_TOKEN: token });
  assert.ok(!fromEnvironment.text.includes('with-0000-escapes') && fromEnvironment.text.includes(`{\\"token\\": \\"${PLACEHOLDER}\\"}`),
    `a sign-in variable holding a quote and a backslash, as JSON writes it: ${fromEnvironment.text.slice(fromEnvironment.text.indexOf('config'), fromEnvironment.text.indexOf('config') + 120)}`);
});
