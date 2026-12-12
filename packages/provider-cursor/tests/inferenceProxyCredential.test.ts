// ------------------------------------------------------------------------------------------------
//                inferenceProxyCredential.test.ts - The SDK's own inference proxy token is protected
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { payload } from './support/mcpFixtures.js';
import { publishPastStore } from './support/mcpAuthStore.js';

test('INFERENCE_PROXY_JWT is protected at any length under the SDK\'s trim and "$" rule', async (t) => {
  const cases = [
    { name: 'a proxy token', value: 'test-value-0000-inference-jwt', text: 'test-value-0000-inference-jwt tail', published: '[REDACTED] tail' },
    { name: 'a short padded token', value: '  jwt7x \n', text: 'jwt7x tail', published: '[REDACTED] tail' },
    // The SDK sends nothing for a value starting with "$", so it is ordinary text.
    { name: 'an unexpanded reference', value: '$INFERENCE_PROXY_TOKEN', text: '$INFERENCE_PROXY_TOKEN tail', published: '$INFERENCE_PROXY_TOKEN tail' },
  ];
  for (const { name, value, text, published } of cases) await t.test(name, async (row) => {
    const original = process.env.INFERENCE_PROXY_JWT;
    process.env.INFERENCE_PROXY_JWT = value;
    row.after(() => { if (original === undefined) delete process.env.INFERENCE_PROXY_JWT; else process.env.INFERENCE_PROXY_JWT = original; });
    const result = await publishPastStore(text);
    assert.equal(result.text, payload(published));
    assert.deepEqual(result.warnings, []);
  });
});
