// ------------------------------------------------------------------------------------------------
//                retired-options.test.ts - Constructor migration errors
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { createAcpProviderDriver } from '../src/index.js';
import { createNodeAcpProviderDriver } from '../src/node/index.js';

test('both ACP constructors reject retired options with native provider migration guidance', () => {
  for (const [option, mapping] of [
    ['sessionInteractions', 'grok-folder-trust-v1'],
    ['sessionInteractions', 'grok-build-1.0.60-session-requests-v1'],
    ['structuredOutputMapping', 'grok-build-1.0.62-structured-output-v1'],
  ] as const) {
    const retired = { [option]: { mapping } };
    const expected = {
      name: 'TypeError',
      message: `ACP option ${option} was removed. Use @agen-ai/provider-grok-build for the native harness.`,
    };
    assert.throws(() => createAcpProviderDriver({
      providerKey: 'test-retired-option',
      createConnection() { assert.fail('The retired option reached connection acquisition.'); },
      ...retired,
    }), expected);
    assert.throws(() => createNodeAcpProviderDriver({
      providerKey: 'test-retired-option',
      launch: { executable: process.execPath, cwd: tmpdir() },
      ...retired,
    }), expected);
  }
});
