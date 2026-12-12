// ------------------------------------------------------------------------------------------------
//                keyRounds.test.ts - A round its bound cuts short keeps every key it opened, and one slow key never starves the rest (review 27 B, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { after } from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { gateKeyRounds } from './support/keyRoundGate.js';
import { endlessEncryptedKey, scryptEncryptedKey } from './support/scryptKey.js';

// The key helper holds nothing of this process open, and Node 22's runner ends a file whose test waits on it alone.
const holding = setInterval(() => undefined, 1_000);
after(() => clearInterval(holding));
const [PASS_A, PASS_B] = ['test-value-0000-passphrase-a', 'test-value-0000-passphrase-b-never-declared'];
/** A key's candidates: each PEM's body on one line, then the declared values in order. */
const many = (count: number) => Array.from({ length: count }, (_, i) => `test-value-0000-${String(i).padStart(4, '0')}-${randomBytes(6).toString('hex')}`);
const guardOf = (declared: readonly string[], keyOpeningMs: number) => createOpenCodeCredentialGuard(
  parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), declared, { keyOpeningMs });
/** The decrypted key's body lines `text` shows. */
const shown = (pem: string, text: string) => pem.split('\n').slice(1, -1).filter((line) => line.length > 16 && text.includes(line)).length;

test('a key a round opens stays protected when the bound then cuts that round short on a later key, and attempts still end', { timeout: 60_000 }, async (t) => {
  // A opens on its third candidate, PASS_A; B, never opened, has had two attempts when the round's bound fires.
  const gate = gateKeyRounds(t, (round) => (round === 0 ? { cutAfter: 5 } : {}));
  const [a, b] = [scryptEncryptedKey(PASS_A), scryptEncryptedKey(PASS_B)];
  const guard = guardOf([a.pem, b.pem, PASS_A, ...many(60)], 1_500);
  try {
    await (await gate.round(1)).ended;
    assert.equal(guard.keysPending(), false, 'attempts ended');
    assert.equal(guard.redact(`${a.pkcs8}\n${a.sec1}`), '[REDACTED][REDACTED]');
    assert.equal(guard.protects(b.pkcs8), false);
  } finally {
    guard.dispose();
  }
});

test('through a session: a turn after the round that opened a key was cut short prints that key decrypted, and it reaches no public output', { timeout: 60_000 }, async (t) => {
  // The first round opens A and its bound fires as B's first attempt ends; every later round's fires as its helper starts.
  const gate = gateKeyRounds(t, (round) => (round === 0 ? { cutAfter: 4 } : { cutAfter: 0 }));
  const [a, b] = [scryptEncryptedKey(PASS_A), scryptEncryptedKey(PASS_B)];
  const text = `$ openssl pkcs8 -in a.pem -passin env:PASS_A\n${a.pkcs8}\n$ openssl ec -in a.pem -passin env:PASS_A\n${a.sec1}\nok`;
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_key_rounds', ordinal: 0 };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_key_rounds_one'), openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ], 'msg_key_rounds_two')] } as never, { options: { extraSecretValues: [a.pem, b.pem, PASS_A, ...many(100)],
    limits: { requestTimeoutMs: 1_500, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession();
    await collectOpenCodeTurn(session, openCodeTurn('Work', 'one'));
    await (await gate.round(0)).ended;
    const published = JSON.stringify(await collectOpenCodeTurn(session, openCodeTurn('Show key A decrypted', 'two')));
    assert.ok(published.includes('$ openssl ec'), 'the turn published its text');
    assert.equal(shown(a.pkcs8, published) + shown(a.sec1, published), 0, 'key A\'s decrypted forms reached the public output');
  } finally {
    await harness.dispose();
  }
});

test('a key whose derivation outlasts the round goes to the back: the next round opens the key after it', { timeout: 30_000 }, async (t) => {
  // The first round's bound fires while the endless key derives; the next round's once A has opened, on its third candidate.
  const gate = gateKeyRounds(t, (round) => ({ cutAfter: round === 1 ? 3 : 0 }));
  const a = scryptEncryptedKey(PASS_A);
  const guard = guardOf([endlessEncryptedKey(), a.pem, PASS_A], 600);
  try {
    await (await gate.round(1)).ended;
    assert.equal(guard.protects(a.pkcs8), true, 'the key behind the endless one never opened');
    assert.equal(guard.redact(a.sec1), '[REDACTED]');
  } finally {
    guard.dispose();
  }
});
