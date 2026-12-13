// Review 13 B on r24: URL-source header pairs and object private keys, through the public driver. Fake values only.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';

import { keyedTurn, PLACEHOLDER, writeFiles } from './support/ambientTurns.js';
import { publish } from './support/credentialMatrixHarness.js';
import { temporaryDirectory } from './support/harness.js';

const ordinary = 'release calendar';
const bracket = (text: string) => `<${text}>`;
const hidden = '<[REDACTED]>';
const account = { type: 'external_account', audience: '//iam.googleapis.com/test', subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' };
const adc = (home: string) => ({ GOOGLE_APPLICATION_CREDENTIALS: join(home, 'adc.json') });
const urlSource = (home: string, headers: unknown) => ({
  env: adc(home), homeFiles: { 'adc.json': { ...account, credential_source: { url: 'http://127.0.0.1:9/token', headers } } },
});

// `new Headers` appends a repeated name (case-insensitively) and gaxios sends the combined value "a, b".
for (const [label, headers] of [
  ['pairs', [['X-Api-Key', 'tv-0001'], ['X-Api-Key', 'tv-0002']]],
  ['case-variant object keys', { 'X-Api-Key': 'tv-0001', 'x-api-key': 'tv-0002' }],
] as const) {
  test(`header ${label} / the combined value Headers sends, from parts under the floor`, async (t) => {
    const inputs = ['tv-0001, tv-0002', ordinary].map(bracket);
    const actual = await publish(t, inputs, (home) => urlSource(home, headers));
    assert.deepEqual(actual, [hidden, bracket(ordinary)]);
  });
}
test('header pairs / the combined value from parts at the floor is protected whole', async (t) => {
  const inputs = ['test-value-0001, test-value-0002', ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => urlSource(home, [['X-Api-Key', 'test-value-0001'], ['X-Api-Key', 'test-value-0002']]));
  assert.deepEqual(actual, [hidden, bracket(ordinary)]);
});

test('header pairs / a pair value keeps its written JSON escape', async (t) => {
  const value = 'test-value-0000/x';
  const written = 'test-value-0000\\u002fx';
  const inputs = [value, written, ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: {
      'adc.json': `{"type":"external_account","audience":"//iam.googleapis.com/test","credential_source":{"url":"http://127.0.0.1:9/token","headers":[["X-Api-Key","${written}"]]}}`,
    },
  }));
  assert.deepEqual(actual, [hidden, hidden, bracket(ordinary)]);
});

// The background unlocker opens an encrypted object `key` with its `passphrase`; the decrypted forms are learned once it settles.
test('object private_key / an encrypted PEM key opened by the background unlocker', async (t) => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const passphrase = 'test-value-0000-passphrase';
  const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }).toString();
  const home = await temporaryDirectory(t);
  await writeFiles(home, { 'adc.json': { type: 'service_account', client_email: 'test@example.invalid', private_key: { key: encrypted, passphrase } } });
  const run = await keyedTurn(t, `decrypted ${pkcs8} rsa ${pkcs1} pass ${passphrase} end`, home, adc(home));
  const outputs = JSON.parse(run.text) as { event?: { type: string; payload: { streamKind?: string; delta?: string } } }[];
  const text = outputs.flatMap(({ event }) => event?.type === 'content.delta' && event.payload.streamKind === 'assistant_text' ? [event.payload.delta] : []).join('');
  assert.equal(text, `decrypted ${PLACEHOLDER} rsa ${PLACEHOLDER} pass ${PLACEHOLDER} end`);
});

// Node's key input rejects a non-string passphrase before the key is used; Bun's is assumed alike (author's residual).
test('object private_key / a PEM key with a numeric passphrase', async (t) => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const sec1 = privateKey.export({ type: 'sec1', format: 'pem' }).toString();
  const inputs = [pem.trim(), sec1.trim(), ordinary].map(bracket);
  const actual = await publish(t, inputs, (home) => ({
    env: adc(home), homeFiles: { 'adc.json': { type: 'service_account', client_email: 'test@example.invalid', private_key: { key: pem, passphrase: 12345678 } } },
  }));
  // Over-masking here would be P2 under D68; recorded, not asserted either way.
  t.diagnostic(`numeric passphrase: ${JSON.stringify(actual.map((text) => text === hidden ? 'hidden' : 'visible'))}`);
  assert.equal(actual[2], bracket(ordinary));
});
