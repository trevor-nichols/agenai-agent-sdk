// ------------------------------------------------------------------------------------------------
//                credentialR76Decrypted.test.ts - A decrypted key is the export the worker posts, final line feed included, through the driver - Dependencies: credentialDifferential, displayScriptedTurns, plantedTurns
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test from 'node:test';

import { CODEX_DECRYPTED_KEY_FORMS_PENDING } from '../src/node/keyDecryption.js';
import { replay } from './support/credentialDifferential.js';
import { messageTurn, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

/** Every bound but the one a test exercises is held far beyond any load. */
const HELD_MS = 60_000;
const PASSPHRASE = 'test-value-0000-r76-passphrase';
const R = '[REDACTED]';

const pending = (published: readonly unknown[]) => published.some((output) =>
  (output as { event?: { type?: string; payload?: { code?: string } } }).event?.payload?.code === CODEX_DECRYPTED_KEY_FORMS_PENDING);

// The worker posts `export({ format: 'pem', type: 'pkcs8' })`, which ends with LF: that export is the credential, and its
// text without the LF is a reading with the export's D56 accounting. EC P-256 and Ed25519 exports have odd lengths.
for (const [label, key] of [
  ['RSA 2048, whose even length leaves both thresholds equal', generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey],
  ['EC P-256', generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey],
  ['Ed25519', generateKeyPairSync('ed25519').privateKey],
] as const) test('a decrypted export is judged with its final line feed, through the driver / ' + label, async () => {
  const exported = String((key as KeyObject).export({ format: 'pem', type: 'pkcs8' }));
  const encrypted = String((key as KeyObject).export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: PASSPHRASE }));
  const half = Math.ceil(exported.length / 2);
  const texts = { below: 'before ' + exported.slice(0, half - 1), half: 'before ' + exported.slice(0, half), whole: 'x ' + exported.trimEnd() + ' y' };
  const run = await replay({
    policy: true, extraSecretValues: [encrypted, PASSPHRASE], limits: { keyDecryptionTimeoutMs: HELD_MS },
    turnsByPrompt: { probe: messageTurn(['probe'], 'probe'),
      ...Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, messageTurn([text], name)])) },
  }, async (codex) => {
    const giveUp = Date.now() + HELD_MS;
    while (pending((await playTurn(codex, 'probe')).published)) {
      assert.ok(Date.now() < giveUp, 'the passphrase attempts to end');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const published: unknown[] = [];
    for (const name of Object.keys(texts)) published.push(...(await playTurn(codex, name)).published);
    assert.equal(pending(published), false);
    return published;
  });
  // Only the three cut turns are published, one assistant stream each, in order.
  assert.deepEqual(Object.values(streams(run.published)), [texts.below, 'before ' + R, 'x ' + R + ' y']);
});
