// ------------------------------------------------------------------------------------------------
//                sensitiveMaterial.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  containsHostSensitiveMaterial,
  containsHostUrlCredentialMaterial,
} from '../../src/index.js';
import { SENSITIVE_FIXTURES } from '../fixtures/sensitiveText.js';

test('detects the shared adversarial credential vocabulary', () => {
  for (const fixture of SENSITIVE_FIXTURES) {
    const detect = fixture.urlCredential ? containsHostUrlCredentialMaterial : containsHostSensitiveMaterial;
    assert.equal(detect(fixture.value), true, fixture.label);
  }
  const ordinary = 'request req_1234567890 | token usage is 42 | https://docs.example.invalid/models?id=ordinary';
  assert.equal(containsHostSensitiveMaterial(ordinary), false);
  assert.equal(containsHostUrlCredentialMaterial(ordinary), false);
});

test('a scheme-less signed URL is credential material after text that keeps the whole value from parsing', () => {
  assert.equal(containsHostUrlCredentialMaterial('fetched https://example.invalid then cdn.example.invalid/f?sv=1&sig=canary0019'), true);
});
