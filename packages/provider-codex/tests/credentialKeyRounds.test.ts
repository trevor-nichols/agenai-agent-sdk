// ------------------------------------------------------------------------------------------------
//                credentialKeyRounds.test.ts - A key-attempt round its bound cuts short keeps protecting every key it opened - Dependencies: credentials, keyDecryption, keyWorkerGate, scryptKey
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { storedFixtureValues } from './support/credentialStoredValues.js';
import { CODEX_DECRYPTED_KEY_FORMS_PENDING, CODEX_DECRYPTED_KEY_FORMS_UNTRACED } from '../src/node/keyDecryption.js';
import type { CodexProviderDiagnostic } from '../src/node/options.js';
import { replay } from './support/credentialDifferential.js';
import { messageTurn, streams } from './support/displayScriptedTurns.js';
import { gateKeyWorkers } from './support/keyWorkerGate.js';
import { playTurn } from './support/plantedTurns.js';
import { waitUntil } from './support/providerExecutionReader.js';
import { scryptEncryptedKey } from './support/scryptKey.js';

const HELD_MS = 60_000;
const R = '[REDACTED]';
/** The rounds' bound. Each test mocks `setTimeout`, so a round ends only where the test expires it, whatever scrypt costs. */
const BOUND_MS = 1;

// The attempts run longest value first. Key A (p = 2) is noted first, so a round tries every value on A, which opens on
// the last, then starts B (p = 64) with its own passphrase and is cut there, in this round and in every later one.
const PASS_B = 'test-value-0000-passphrase-b-longest';
const FILLERS = Array.from({ length: 6 }, (_, index) => `test-value-0000-filler-${index}`);
const PASS_A = 'test-value-0000-pass-a';
const A = scryptEncryptedKey(PASS_A, 2);
const B = scryptEncryptedKey(PASS_B, 64);
const body = (pem: string) => pem.split('\n')[1]!;

test('a round cut while one key derives keeps protecting the key it opened in every later round, and the other stays pending', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Every worker keeps B's answers from the provider, so however long a round takes to be cut, B's attempt cannot land.
  const workers = gateKeyWorkers(t, () => ({ key: body(B.encrypted) }));
  let untraced = 0;
  const set = createCodexCredentialSet({ keyDecryptionTimeoutMs: BOUND_MS, extraSecretValues: [A.encrypted, B.encrypted] });
  set.onDecryptionUntraced(() => { untraced++; });
  set.learnStored(storedFixtureValues([PASS_B, ...FILLERS, PASS_A]));
  const attempted: number[] = [];
  /** Ends round `index` with the bound once its worker has ended an attempt on B, whose answer is held, and `ready` holds. */
  const cut = async (index: number, ready: () => boolean) => {
    await waitUntil(() => workers[index]?.heldAnswer() === true && ready(), `round ${index + 1} to attempt B`, HELD_MS);
    attempted.push(workers[index]!.attempted());
    t.mock.timers.tick(BOUND_MS);
  };
  await cut(0, () => set.replace(A.decrypted) === R);
  const protectedNow = () => ({ a: set.replace(A.decrypted) === R, aSec1: set.replace(A.sec1) === R, b: set.replace(B.decrypted) === R, pending: set.decryptionPending() });
  const afterCut = { cuts: untraced, ...protectedNow() };
  for (let round = 1; round < 4; round++) {
    set.learnStored([]);
    await cut(round, () => true);
  }
  const later = { cuts: untraced, ...protectedNow() };
  await set.dispose();
  assert.deepEqual({ attempted, afterCut, later }, {
    attempted: [2, 1, 1, 1],
    afterCut: { cuts: 1, a: true, aSec1: true, b: false, pending: true },
    later: { cuts: 4, a: true, aSec1: true, b: false, pending: true },
  });
});

// Through the driver the instance also holds the replay's planted credentials, tried longest first, so A's passphrase is
// the longest value here: every round opens A on its first attempt, then starts on B and is cut there.
const PASS_A_FIRST = `test-value-0000-pass-a-first-${'0'.repeat(120)}`;
const A_FIRST = scryptEncryptedKey(PASS_A_FIRST, 2);

test('through the driver, after that cut a turn printing both keys hides the opened one and warns before the other', async (t) => {
  // Mocked until that cut only: the turn runs on real timers. Every worker keeps B's answers from the provider, so no
  // round, the first or one the turn starts, can open B.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workers = gateKeyWorkers(t, () => ({ key: body(B.encrypted) }));
  let untraced = 0;
  const text = `A:\n${A_FIRST.decrypted}\nB:\n${B.decrypted}\n`;
  const run = await replay({
    policy: true,
    extraSecretValues: [A_FIRST.encrypted, B.encrypted, PASS_B, PASS_A_FIRST],
    limits: { keyDecryptionTimeoutMs: BOUND_MS },
    onDiagnostic: (diagnostic: CodexProviderDiagnostic) => { if (diagnostic.reasonCode === CODEX_DECRYPTED_KEY_FORMS_UNTRACED) untraced++; },
    turnsByPrompt: { keys: messageTurn([text.slice(0, 200), text.slice(200)]) },
  }, async (codex) => {
    await waitUntil(() => (workers[0]?.delivered() ?? 0) >= 1 && workers[0]!.heldAnswer(), 'the first round to open A and attempt B', HELD_MS);
    t.mock.timers.tick(BOUND_MS);
    t.mock.timers.reset();
    await waitUntil(() => untraced >= 1, 'the bound to cut the first round', HELD_MS);
    return (await playTurn(codex, 'keys')).published;
  });
  const order = run.published.flatMap((output) => {
    const event = (output as { event?: { type?: string; payload?: { code?: string } } }).event;
    if (event?.type === 'runtime.warning') return [event.payload?.code ?? ''];
    return JSON.stringify(output).includes(body(B.decrypted)) ? ['printed B'] : [];
  });
  const warned = order.indexOf(CODEX_DECRYPTED_KEY_FORMS_PENDING);
  assert.deepEqual({
    aHidden: !JSON.stringify(run.published).includes(body(A_FIRST.decrypted)),
    warnedBeforeB: warned >= 0 && warned < order.indexOf('printed B'),
    // The decrypted key is the export the worker posts, its final LF included, so the LF printed after it goes too.
    streamedStartsHidden: Object.values(streams(run.published)).join('').startsWith(`A:\n${R}B:\n`),
  }, { aHidden: true, warnedBeforeB: true, streamedStartsHidden: true });
});
