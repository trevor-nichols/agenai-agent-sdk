import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { CODEX_CREDENTIAL_SOURCES } from '../src/node/credentialSources.js';
import { EXPECTED_CREDENTIAL_SOURCES as EXPECTED } from './support/credentialSourceExpectations.js';
import { CREDENTIAL_MATRIX_ROUTES } from './support/credentialSourceFixtures.js';

test('the credential source table agrees with the independent item 6 route inventory', () => {
  const policies = Object.fromEntries(Object.entries(CODEX_CREDENTIAL_SOURCES).map(([key, source]) => {
    const { ambientCensus: _census, ...policy } = { ambientCensus: undefined, ...source };
    return [key, policy];
  }));
  assert.deepEqual(policies, EXPECTED);
  const tested = new Set<string>(CREDENTIAL_MATRIX_ROUTES.map((route) => route.key));
  // Decryption requires a valid encrypted key fixture, covered by the isolated key-decryption suites.
  tested.add('decryptedKey');
  // The wire and readable requirements have dedicated public coverage with source-specific controls.
  tested.add('managedHeader');
  // Vendor encoders have dedicated public pair, ordinary control and stream tests.
  tested.add('proxyBasic');
  tested.add('oauthBasic');
  assert.deepEqual([...tested].sort(), Object.keys(EXPECTED).sort());
});
