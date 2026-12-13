// ------------------------------------------------------------------------------------------------
//                declaredWhole.test.ts - A value the application declares is protected whole, PEM text included (item 6, review 23 P2)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';

const guardOf = (declared: readonly string[]) => createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), declared);

test('review 23: a declared secret holding a certificate block beside a passphrase is protected whole', () => {
  const declared = 'tls-bundle-passphrase=test-value-0000-bundle-pass\n-----BEGIN CERTIFICATE-----\nMIIBdeclared0000\n-----END CERTIFICATE-----';
  assert.equal(guardOf([declared]).redact(`cat bundle.txt\n${declared}\n`), 'cat bundle.txt\n[REDACTED]\n');
});

test('review 23: a declared secret that is a certificate alone is protected', () => {
  const declared = '-----BEGIN CERTIFICATE-----\nMIIBdeclaredcertificate0000\n-----END CERTIFICATE-----';
  assert.equal(guardOf([declared]).redact(declared), '[REDACTED]');
});

test('review 23: a providerEnv value, which the application declares too, is protected whole, PEM text on its one line included', () => {
  const bundle = 'client-passphrase=test-value-0000-env-pass -----BEGIN CERTIFICATE-----MIIBproviderenv0000-----END CERTIFICATE-----';
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: { providerEnv: { CORP_CLIENT_BUNDLE: bundle } }, env: {} }));
  assert.equal(guard.redact(bundle), '[REDACTED]');
});
