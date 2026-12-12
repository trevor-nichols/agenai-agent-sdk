// ------------------------------------------------------------------------------------------------
//                credentialKeyDecryption.test.ts - Passphrase attempts on an scrypt key run after learning, off the event loop, under their own bound - Dependencies: credentials, keyWorkerGate, scryptKey
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { storedFixtureValues } from './support/credentialStoredValues.js';
import { CODEX_DECRYPTED_KEY_FORMS_PENDING } from '../src/node/keyDecryption.js';
import { createCodexScriptResponder, createCodexScriptState, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { gateKeyWorkers } from './support/keyWorkerGate.js';
import { waitUntil } from './support/providerExecutionReader.js';
import { scryptEncryptedKey } from './support/scryptKey.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

/** Every bound but the one a test exercises is held far beyond any load. */
const HELD_MS = 60_000;
/** A bound under mocked `setTimeout`: it ends a run only where the test expires it. */
const MOCKED_BOUND_MS = 1;
/** How many attempts a run answers before the test ends it. */
const PER_RUN = 20;
/** Tried last: every value the set holds is longer, and longer values are tried first. */
const PASSPHRASE = 'test-value-0000-pass';
const MANY = Array.from({ length: 80 }, (_, index) => `test-value-0000-stored-many-${String(index).padStart(4, '0')}`);
const KEY = scryptEncryptedKey(PASSPHRASE);
const hidden = (set: { replace: (text: string) => string }, value: string) => set.replace(value) === '[REDACTED]';

/** What one wrong attempt costs the thread that makes it, on this machine and under its present load. */
function attemptCost(): number {
  const costs = [0, 1, 2].map(() => {
    const began = performance.now();
    try { createPrivateKey({ key: KEY.encrypted, passphrase: 'test-value-0000-wrong' }); } catch { /* the wrong passphrase */ }
    return performance.now() - began;
  });
  return costs.sort((left, right) => left - right)[1]!;
}

/** The longest the event loop went without running a timer, from now until `stop`. */
function loopGaps() {
  let last = performance.now();
  let worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - last);
    last = now;
  }, 2);
  return () => { clearInterval(timer); return Math.max(worst, performance.now() - last); };
}

test('an scrypt key and many values: learning returns before any attempt, the attempts never hold the event loop, and the key is protected decrypted', async () => {
  const cost = attemptCost();
  const set = createCodexCredentialSet({ keyDecryptionTimeoutMs: HELD_MS, extraSecretValues: [KEY.encrypted] });
  const stop = loopGaps();
  const began = performance.now();
  set.learnStored(storedFixtureValues([...MANY, PASSPHRASE]));
  const learning = performance.now() - began;
  const learnedAtOnce = [...MANY, PASSPHRASE].every((value) => hidden(set, value));
  await waitUntil(() => !set.decryptionPending(), 'the attempts to end', HELD_MS);
  const worst = stop();
  // On the event loop the attempts would cost about MANY.length times `cost` at once.
  assert.deepEqual({ learnedAtOnce, learningFast: learning < 10 * cost, loopFree: worst < 10 * cost, decrypted: hidden(set, KEY.decrypted) },
    { learnedAtOnce: true, learningFast: true, loopFree: true, decrypted: true }, `learning ${Math.round(learning)} ms, worst gap ${Math.round(worst)} ms, one attempt ${Math.round(cost)} ms`);
});

test("the attempts' own bound warns once at its expiry and cuts none of the learning short", async (t) => {
  let untraced = 0;
  const set = createCodexCredentialSet({ keyDecryptionTimeoutMs: 50, extraSecretValues: [KEY.encrypted] });
  // The learning after the expiry starts another run; it ends here, before the next test counts key workers.
  t.after(() => set.dispose());
  set.onDecryptionUntraced(() => { untraced++; });
  set.learnStored(storedFixtureValues([...MANY, PASSPHRASE]));
  await waitUntil(() => untraced > 0, 'the bound to expire', HELD_MS);
  // The stopped worker's exit is no second warning.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const warned = untraced;
  set.learnStored(storedFixtureValues(['test-value-0000-learned-after-expiry']));
  assert.deepEqual({ warned, learned: [...MANY, PASSPHRASE, 'test-value-0000-learned-after-expiry', KEY.encrypted].every((value) => hidden(set, value)) },
    { warned: 1, learned: true });
});

test('a value the bound cut off is tried by a later run, so the key is protected decrypted once a run reaches its passphrase', async (t) => {
  // The bound is mocked, so each run ends where the test expires it. Each worker delivers its first twenty answers, far
  // fewer than the candidates, and keeps the rest from the provider, so every cut falls after exactly twenty attempts.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const workers = gateKeyWorkers(t, () => ({ afterAnswers: PER_RUN }));
  let untraced = 0;
  const set = createCodexCredentialSet({ keyDecryptionTimeoutMs: MOCKED_BOUND_MS, extraSecretValues: [KEY.encrypted] });
  t.after(() => set.dispose());
  set.onDecryptionUntraced(() => { untraced++; });
  set.learnStored(storedFixtureValues([...MANY, PASSPHRASE]));
  let runs = 0;
  while (set.decryptionPending()) {
    assert.ok(runs < Math.ceil((MANY.length + 1) / PER_RUN), 'each run tries values the last one did not reach');
    const run = runs++;
    await waitUntil(() => !set.decryptionPending() || (workers[run]?.delivered() ?? 0) >= PER_RUN, `run ${run + 1} to answer ${PER_RUN} attempts`, HELD_MS);
    if (!set.decryptionPending()) break;
    t.mock.timers.tick(MOCKED_BOUND_MS);
    // A later turn's store reads start the next background run.
    set.learnStored([]);
  }
  // The fifth run reached the passphrase: the block opened, and nothing is left to try on it.
  assert.deepEqual({ runs, cuts: untraced, decrypted: hidden(set, KEY.decrypted) }, { runs: 5, cuts: 4, decrypted: true });
});

test('a turn that starts while attempts are pending warns, and once they end a turn does not', async (t) => {
  const state = createCodexScriptState();
  let native = 0;
  const harness = await materializeProbedCodexInstance({
    session: () => {
      const respond = createCodexScriptResponder({}, state);
      return createScriptedCodexProcess([], (message, process) => {
        if (!('id' in message && 'method' in message && message.method === 'turn/start')) {
          for (const reply of respond(message)) process.push(reply);
          return;
        }
        // A turn that starts and completes, and nothing else.
        const turn = { id: `scrypt-native-${++native}`, items: [], status: 'inProgress' };
        const { threadId } = message.params as { threadId: string };
        process.push({ id: message.id, result: { turn } });
        process.push({ method: 'turn/started', params: { threadId, turn } });
        process.push({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
      });
    },
    options: { extraSecretValues: [KEY.encrypted, ...MANY, PASSPHRASE], limits: { keyDecryptionTimeoutMs: HELD_MS } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('scrypt-turns'), onBindingCreated() {},
  });
  t.after(() => session.close({ reason: 'other' }));
  let turns = 0;
  const warns = async () => {
    const codes: string[] = [];
    for await (const output of session.startTurn({ turnId: parseAgentTurnId(`scrypt-turn-${++turns}`), parts: [{ type: 'text', text: 'Continue.' }], interactionMode: 'default' }).outputs) {
      if (output.kind === 'event' && output.event.type === 'runtime.warning') codes.push((output.event.payload as { code: string }).code);
    }
    return codes.includes(CODEX_DECRYPTED_KEY_FORMS_PENDING);
  };
  const first = await warns();
  const giveUp = Date.now() + HELD_MS;
  let later = true;
  while (later && Date.now() < giveUp) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    later = await warns();
  }
  assert.deepEqual({ first, later }, { first: true, later: false });
});

test('a session opens on an instance declaring an scrypt key and many values without the event loop stopping for the attempts', async (t) => {
  const cost = attemptCost();
  const reasons: string[] = [];
  const state = createCodexScriptState();
  const stop = loopGaps();
  const harness = await materializeProbedCodexInstance({
    session: () => {
      const respond = createCodexScriptResponder({}, state);
      return createScriptedCodexProcess([], (message, process) => { for (const reply of respond(message)) process.push(reply); });
    },
    options: { extraSecretValues: [KEY.encrypted, ...MANY, PASSPHRASE], onDiagnostic: (diagnostic) => { reasons.push(diagnostic.reasonCode); } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('scrypt-open'), onBindingCreated() {},
  });
  await session.close({ reason: 'other' });
  const worst = stop();
  assert.ok(worst < 10 * cost, `the event loop stopped for ${Math.round(worst)} ms; one attempt costs ${Math.round(cost)} ms`);
  assert.ok(!reasons.includes('codex_session_open_timeout'), reasons.join(', '));
});
