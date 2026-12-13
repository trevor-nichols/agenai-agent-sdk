// Review 13 B: a converted non-string field's spelling as written in the ADC file (item 6: "protected as written in its store's own
// encoding, because a tool that prints the file shows that form"). Fake values only.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { publish } from './support/credentialMatrixHarness.js';

const ordinary = 'release calendar';
const bracket = (text: string) => `<${text}>`;
const hidden = '<[REDACTED]>';
const adc = (home: string) => ({ GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') });

for (const [label, url] of [
  ['string', '"http://127.0.0.1:9/?x-token=test-value-0000\\u002fpart"'],
  ['one-element array', '["http://127.0.0.1:9/?x-token=test-value-0000\\u002fpart"]'],
] as const) {
  test(`URL source / ${label} address: the query value as decoded and as written`, async (t) => {
    const inputs = ['test-value-0000/part', 'test-value-0000\\u002fpart', ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => ({
      env: adc(home), homeFiles: {
        'adc.json': `{"type":"external_account","audience":"//iam.googleapis.com/test","credential_source":{"url":${url}}}`,
      },
    }));
    assert.deepEqual(actual, [hidden, hidden, bracket(ordinary)]);
  });
}

test('authorized user / a numeric refresh token beyond 2^53: the value sent and the literal written', async (t) => {
  const written = '12345678901234567891';
  const sent = String(JSON.parse(written));
  const inputs = [sent, written, ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: {
      'adc.json': `{"type":"authorized_user","client_id":"test-client-0000","client_secret":"test-value-0001","refresh_token":${written}}`,
    },
  }));
  t.diagnostic(`sent ${sent} written ${written}`);
  assert.deepEqual(actual, [hidden, hidden, bracket(ordinary)]);
});
