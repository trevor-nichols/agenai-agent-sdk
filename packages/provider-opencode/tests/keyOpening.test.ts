// ------------------------------------------------------------------------------------------------
//                keyOpening.test.ts - Passphrase attempts run off the event loop, after the reads, under their own bound (item 6, Cursor review 32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { after } from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { gateKeyRounds } from './support/keyRoundGate.js';
import { scryptEncryptedKey } from './support/scryptKey.js';

const PASSPHRASE = 'scrypt-key-passphrase-0000';
// The key helper holds nothing of this process open, and Node 22's runner ends a file whose test waits on it alone.
const holding = setInterval(() => undefined, 1_000);
after(() => clearInterval(holding));
/**
 * Values a guard protects, each a candidate passphrase. A key's candidates are its PEM's body on one line, these, then the
 * passphrase: `count` + 2 attempts.
 */
const many = (count: number) => Array.from({ length: count }, () => `declared-value-${randomBytes(9).toString('hex')}`);
const guardOf = (declared: readonly string[], keyOpeningMs?: number) => createOpenCodeCredentialGuard(
  parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), declared, keyOpeningMs === undefined ? {} : { keyOpeningMs });

/**
 * The longest the event loop was held while `work` ran, from a 10 ms interval. A hold that ends as `work` settles is cut
 * off by its own completion before the interval can run again, so the time since the last tick counts too.
 */
async function longestHold(work: () => Promise<unknown>): Promise<number> {
  let [last, longest] = [performance.now(), 0];
  const ticker = setInterval(() => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  }, 10);
  try {
    await work();
  } finally {
    clearInterval(ticker);
  }
  return Math.max(longest, performance.now() - last);
}

test('an scrypt-encrypted key tried with 300 values never holds the event loop; output waits, then its decrypted forms stay hidden', { timeout: 60_000 }, async (t) => {
  const gate = gateKeyRounds(t);
  // The round has no bound, and output waits for it as long as Node's longest timer, so it makes every attempt. A cheaper
  // derivation keeps it short; together its attempts would still hold the event loop for over a second if they ran on it.
  const key = scryptEncryptedKey(PASSPHRASE, 4_096);
  const created = performance.now();
  const guard = guardOf([key.pem, ...many(300), PASSPHRASE], 2 ** 31 - 1);
  assert.ok(performance.now() - created < 1_000, 'learning the values returns at once');
  assert.ok(guard.refreshed(), 'output waits while the key is tried');
  const held = await longestHold(() => guard.refreshed()!);
  assert.ok(held < 250, `the event loop was held ${Math.round(held)} ms`);
  assert.deepEqual(gate.rounds.map((round) => round.delivered()), [302], 'one round tried every candidate');
  assert.equal(guard.redact(`${key.pkcs8}\n${key.sec1}`), '[REDACTED][REDACTED]');
});

test('a round of attempts past its own bound warns, and neither cuts short a read beside it nor holds output for long', { timeout: 30_000 }, async () => {
  const key = scryptEncryptedKey(PASSPHRASE);
  const guard = guardOf([], 150);
  try {
    const late: unknown[] = [];
    guard.whenRefreshLate((scope) => late.push(scope ?? 'unscoped'));
    const read = guard.holding({});
    read.sending(20_000);
    guard.observeSavedAccounts({ data: [key.pem, ...many(300), PASSPHRASE].map((value) => ({ value: { key: value } })) });
    const asked = performance.now();
    read.done(true);
    await guard.refreshed();
    assert.ok(performance.now() - asked < 3_000, `output waited ${Math.round(performance.now() - asked)} ms`);
    assert.deepEqual(late, ['unscoped'], 'the attempts, not the read, were late');
    assert.equal(guard.protects(key.pkcs8), false);
  } finally {
    // Its background rounds would otherwise go on into the next test's gated rounds.
    guard.dispose();
  }
});

test('a candidate a round\'s bound cut off is tried later in the background, never dropped: the key opens, and is pending until then', { timeout: 60_000 }, async (t) => {
  // The first round's bound fires once two candidates were tried; the background round after it has none.
  const gate = gateKeyRounds(t, (round) => (round === 0 ? { cutAfter: 2 } : {}));
  const key = scryptEncryptedKey(PASSPHRASE);
  const guard = guardOf([key.pem, ...many(60), PASSPHRASE]);
  await guard.refreshed();
  assert.equal(guard.protects(key.pkcs8), false, 'the first round ran out before the passphrase');
  assert.equal(guard.keysPending(), true);
  await (await gate.round(1)).ended;
  assert.deepEqual(gate.rounds.map((round) => round.delivered()), [2, 60], 'the background round tried every candidate the first did not');
  assert.equal(guard.redact(`${key.pkcs8}\n${key.sec1}`), '[REDACTED][REDACTED]');
  assert.equal(guard.keysPending(), false);
});

test('a turn while a key\'s candidates are still tried warns that its decrypted forms may show; one after they are, does not', { timeout: 90_000 }, async (t) => {
  // Each round's bound fires as its helper starts until the first turn has ended; the next round then has none.
  let tried = false;
  const gate = gateKeyRounds(t, () => (tried ? {} : { cutAfter: 0 }));
  const key = scryptEncryptedKey(PASSPHRASE);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_keys_one'), openCodeSyntheticTurn([], 'msg_keys_two')] },
    { options: { extraSecretValues: [key.pem, ...many(60), PASSPHRASE], limits: { requestTimeoutMs: 1_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession();
    const warned = async (turnId: string) => (await collectOpenCodeTurn(session, openCodeTurn('Work', turnId))).events
      .some((event) => event.type === 'runtime.warning' && (event.payload as { code?: string }).code === 'opencode_credential_keys_pending');
    assert.equal(await warned('one'), true);
    tried = true;
    await (await gate.next()).ended;
    assert.equal(await warned('two'), false);
  } finally {
    await harness.dispose();
  }
});

test('the attempts begin only once the reads in flight have learned their values', { timeout: 30_000 }, async () => {
  const key = scryptEncryptedKey(PASSPHRASE, 1_024);
  const guard = guardOf([]);
  const read = guard.holding({});
  guard.observeSavedAccounts({ data: [key.pem, PASSPHRASE].map((value) => ({ value: { key: value } })) });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(guard.protects(key.pkcs8), false, 'not tried while the read is in flight');
  read.done(true);
  await guard.refreshed();
  assert.equal(guard.protects(key.pkcs8), true);
});
