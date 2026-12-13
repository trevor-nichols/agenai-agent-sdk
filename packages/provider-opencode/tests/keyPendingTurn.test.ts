// ------------------------------------------------------------------------------------------------
//                keyPendingTurn.test.ts - A turn running while key attempts begin warns in that turn (review 26 B, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { scryptEncryptedKey } from './support/scryptKey.js';

const PASSPHRASE = 'test-value-0000-scrypt-passphrase';
const many = (count: number) => Array.from({ length: count }, (_, i) => `test-value-0000-${String(i).padStart(4, '0')}-${randomBytes(6).toString('hex')}`);
const textEvents = (id: string, text: string) => {
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: id, ordinal: 0 };
  return [{ event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } }];
};
const codes = (events: readonly { type: string; payload?: unknown }[]) => events.filter((event) => event.type === 'runtime.warning')
  .map((event) => (event.payload as { code?: string }).code);

test('a key another client saves mid-turn, whose round its bound cuts short, is warned of in that turn before its decrypted form shows', { timeout: 60_000 }, async () => {
  const key = scryptEncryptedKey(PASSPHRASE);
  const account = { id: 'cred_review26b', integrationID: 'anthropic', label: 'Later', active: true, value: { type: 'key', key: key.pem } };
  const printed = `$ openssl ec -in k.pem -passin env:P\n${key.sec1}\n${key.pkcs8}\nok`;
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { credentialsSaved: true } as never, { event: { type: 'credential.updated', data: {} } }, { pauseMs: 2_000 } as never,
    ...textEvents('msg_key_pending_turn', printed), { pauseMs: 12_000 } as never,
  ], 'msg_key_pending')], lateCredentials: [account] } as never,
  { options: { extraSecretValues: [...many(60), PASSPHRASE], limits: { requestTimeoutMs: 1_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const turn = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Log in, then show the key'));
    const text = JSON.stringify(turn);
    assert.ok(text.includes('$ openssl ec'), 'the turn published its text');
    const warned = turn.events.findIndex((event) => event.type === 'runtime.warning' && (event.payload as { code?: string }).code === 'opencode_credential_keys_pending');
    const shown = turn.events.findIndex((event) => JSON.stringify(event).includes('$ openssl ec'));
    assert.ok(warned >= 0, `the turn warned ${JSON.stringify(codes(turn.events))}`);
    assert.ok(warned < shown, 'the warning comes before the text that may show the key decrypted');
    assert.equal(codes(turn.events).filter((code) => code === 'opencode_credential_keys_pending').length, 1, 'once per turn');
  } finally {
    await harness.dispose();
  }
});
