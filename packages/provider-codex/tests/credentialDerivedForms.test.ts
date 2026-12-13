// ------------------------------------------------------------------------------------------------
//                credentialDerivedForms.test.ts - An encrypted key's decrypted forms with its protected passphrase, and every value's JSON-escaped form - Dependencies: credentials
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { storedFixtureValues } from './support/credentialStoredValues.js';
import { waitUntil } from './support/providerExecutionReader.js';

/** Every bound but the one a test exercises is held far beyond any load. */
const HELD_MS = 60_000;
const PASSPHRASE = 'test-value-0000-key-passphrase';
const R = '[REDACTED]';

function keys() {
  const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey;
  const pem = (key: typeof ec, type: 'pkcs8' | 'sec1' | 'pkcs1', encrypted = false) => String(key.export({
    format: 'pem', type, ...(encrypted ? { cipher: 'aes-256-cbc', passphrase: PASSPHRASE } : {}),
  })).trim();
  return {
    encrypted: { ecPkcs8: pem(ec, 'pkcs8', true), rsaPkcs1: pem(rsa, 'pkcs1', true) },
    decrypted: [pem(ec, 'pkcs8'), pem(ec, 'sec1'), pem(rsa, 'pkcs8'), pem(rsa, 'pkcs1')],
  };
}
const shown = (set: ReturnType<typeof createCodexCredentialSet>, text: string) => set.replace(`printed ${text} here`) !== `printed ${R} here`;

test('an encrypted private key whose passphrase the provider also protects is protected in every decrypted form, whichever came first', async () => {
  const { encrypted, decrypted } = keys();
  const held = { keyDecryptionTimeoutMs: HELD_MS };
  const declared = createCodexCredentialSet({ ...held, extraSecretValues: [encrypted.ecPkcs8, encrypted.rsaPkcs1, PASSPHRASE] });
  const later = createCodexCredentialSet({ ...held, extraSecretValues: [`${encrypted.ecPkcs8}\n${encrypted.rsaPkcs1}`] });
  later.learnStored(storedFixtureValues([PASSPHRASE]));
  const unknown = createCodexCredentialSet({ ...held, extraSecretValues: [encrypted.ecPkcs8, encrypted.rsaPkcs1] });
  await waitUntil(() => [declared, later, unknown].every((set) => !set.decryptionPending()), 'the passphrase attempts to end', HELD_MS);

  assert.deepEqual({
    declared: decrypted.filter((form) => shown(declared, form)).length,
    later: decrypted.filter((form) => shown(later, form)).length,
    // Without its passphrase no decrypted form can be known; the encrypted block itself stays protected.
    unknown: decrypted.filter((form) => shown(unknown, form)).length,
    encrypted: [encrypted.ecPkcs8, encrypted.rsaPkcs1].filter((form) => shown(unknown, form)).length,
  }, { declared: 0, later: 0, unknown: 4, encrypted: 0 });
});

test('every protected value with characters JSON escapes is protected JSON-escaped too, whatever its source', () => {
  const declared = 'test-value-0000-declared "quoted"\nsecond line';
  const stored = 'test-value-0000-stored\\backslash';
  const environment = 'sk-test-value-0000-"environment"';
  const redacted = 'test-value-0000-header "value"';
  const set = createCodexCredentialSet({ extraSecretValues: [declared], env: { OPENAI_API_KEY: environment } });
  set.learnStored(storedFixtureValues([stored]));
  set.learnRedacted([{ key: 'redactedMap', name: 'x-api-key', value: redacted, raw: [] }]);
  const escaped = (value: string) => JSON.stringify(value).slice(1, -1);

  assert.deepEqual([declared, stored, environment, redacted].map((value) => [shown(set, value), shown(set, escaped(value))]),
    Array(4).fill([false, false]));
});
