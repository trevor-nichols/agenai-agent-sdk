// ------------------------------------------------------------------------------------------------
//                credentialKeyWorker.test.ts - The key worker never holds the process, runs alone, stops with the instance, and warns a turn it began during - Dependencies: credentials, keyWorkerGate, scryptKey
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import workerThreads from 'node:worker_threads';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { createCodexCredentialSet } from '../src/node/credentials.js';
import { storedFixtureValues } from './support/credentialStoredValues.js';
import { CODEX_DECRYPTED_KEY_FORMS_PENDING } from '../src/node/keyDecryption.js';
import { createCodexScriptResponder, createCodexScriptState, createScriptedCodexProcess } from '../src/testing/index.js';
import { CODEX_RECORDED_CONFIG_READ } from '../src/testing/script.js';
import { codexSessionInput } from './support/codexHarness.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { gateKeyWorkers } from './support/keyWorkerGate.js';
import { waitUntil } from './support/providerExecutionReader.js';
import { scryptEncryptedKey } from './support/scryptKey.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

/** Every bound is held far beyond any load, so the attempts outlast what each test checks. */
const HELD_MS = 60_000;
/** A bound under mocked `setTimeout`: it ends a run only where the test expires it. */
const MOCKED_BOUND_MS = 1;
const PASSPHRASE = 'test-value-0000-pass';
const KEY = scryptEncryptedKey(PASSPHRASE);
const many = (count: number, tag: string) => Array.from({ length: count }, (_, index) => `test-value-0000-stored-${tag}-${String(index).padStart(4, '0')}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const here = dirname(fileURLToPath(import.meta.url));

/** The key workers Node makes: how many live, how many were made, and the environment and arguments each was given. */
function trackWorkers(t: TestContext) {
  const Original = workerThreads.Worker;
  const state = { live: 0, created: 0, given: [] as unknown[] };
  (workerThreads as { Worker: unknown }).Worker = class extends Original {
    constructor(...args: ConstructorParameters<typeof Original>) {
      super(...args);
      state.live++;
      state.created++;
      state.given.push({ env: args[1]?.env, execArgv: args[1]?.execArgv });
      this.once('exit', () => { state.live--; });
    }
  };
  syncBuiltinESMExports();
  t.after(() => { (workerThreads as { Worker: unknown }).Worker = Original; syncBuiltinESMExports(); });
  return state;
}

/** What one wrong attempt costs the thread that makes it, on this machine and under its present load. */
function attemptCost(): number {
  const costs = [0, 1, 2].map(() => {
    const began = performance.now();
    try { createPrivateKey({ key: KEY.encrypted, passphrase: 'test-value-0000-wrong' }); } catch { /* the wrong passphrase */ }
    return performance.now() - began;
  });
  return costs.sort((left, right) => left - right)[1]!;
}

const scripted = () => {
  const respond = createCodexScriptResponder({}, createCodexScriptState());
  return createScriptedCodexProcess([], (message, process) => { for (const reply of respond(message)) process.push(reply); });
};

test("a run of attempts never keeps the process alive, and none of the host's preloads runs in its worker", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-key-worker-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const marker = join(base, 'loaded-in-worker');
  const preload = join(base, 'preload.mjs');
  await writeFile(preload, `import { appendFileSync } from 'node:fs';\nimport { isMainThread } from 'node:worker_threads';\nif (!isMainThread) appendFileSync(${JSON.stringify(marker)}, 'worker\\n');\n`);
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ['--import', join(here, 'support', 'homeGuard.mjs'), '--import', 'tsx', '--import', preload, join(here, 'support', 'keyWorkerChild.ts')],
      { cwd: join(here, '..'), timeout: 2 * HELD_MS }, (error, out) => (error ? reject(error) : resolve(out)));
  });
  const loaded = await readFile(marker, 'utf8').catch(() => '');
  assert.deepEqual({ exit: stdout.trim(), loadedInWorker: loaded }, { exit: 'pending at exit: true', loadedInWorker: '' });
});

test('disposing the instance ends a running worker before it returns, with no diagnostic, and the worker had an empty environment', async (t) => {
  const cost = attemptCost();
  const workers = trackWorkers(t);
  let disposing = false;
  const after: string[] = [];
  const harness = await materializeProbedCodexInstance({
    session: scripted,
    options: {
      extraSecretValues: [KEY.encrypted, ...many(600, 'disposed'), PASSPHRASE],
      limits: { keyDecryptionTimeoutMs: HELD_MS },
      onDiagnostic: (diagnostic) => { if (disposing) after.push(diagnostic.reasonCode); },
    },
  });
  await waitUntil(() => workers.live === 1, 'the key worker to start', HELD_MS);
  const made = workers.created;
  disposing = true;
  const began = performance.now();
  await harness.dispose();
  const took = performance.now() - began;
  const liveAtReturn = workers.live;
  await sleep(300);
  // A dispose that waited the run out would take hundreds of attempts.
  assert.deepEqual({ liveAtReturn, ended: took < 300 * cost, made: workers.created - made, after, given: workers.given },
    { liveAtReturn: 0, ended: true, made: 0, after: [], given: workers.given.map(() => ({ env: {}, execArgv: [] })) },
    `the dispose took ${Math.round(took)} ms; one attempt costs ${Math.round(cost)} ms`);
});

test('a run its bound cuts short keeps every key it already opened protected, and a later run opens the key still deriving', async (t) => {
  // The bound is mocked, so the first run ends where the test expires it and the later run is never cut.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = 'test-value-0000-pass-opened-first-and-longest';
  const [opened, deriving] = [scryptEncryptedKey(first), scryptEncryptedKey(PASSPHRASE)];
  // The first worker keeps the second key's answers from the provider, so its run is cut once an attempt on that key has
  // ended without the provider hearing of it; the later worker holds nothing.
  const workers = gateKeyWorkers(t, (index) => index === 0 ? { key: deriving.encrypted.split('\n')[1]! } : {});
  let untraced = 0;
  // The first key opens on its first attempt; the bound ends the run while the second, whose passphrase is tried last, derives.
  const set = createCodexCredentialSet({ keyDecryptionTimeoutMs: MOCKED_BOUND_MS, extraSecretValues: [opened.encrypted, deriving.encrypted] });
  set.onDecryptionUntraced(() => { untraced++; });
  set.learnStored(storedFixtureValues([...many(60, 'two-keys'), first, PASSPHRASE]));
  await waitUntil(() => set.replace(opened.decrypted) === '[REDACTED]' && workers[0]?.heldAnswer() === true,
    'the first key to open and an attempt on the second to end', HELD_MS);
  t.mock.timers.tick(MOCKED_BOUND_MS);
  const atBound = { cuts: untraced, opened: set.replace(opened.decrypted), deriving: set.decryptionPending() };
  set.learnStored([]);
  await waitUntil(() => !set.decryptionPending(), 'a later run to open the key still deriving', HELD_MS);
  assert.deepEqual({ atBound, after: [opened, deriving].map((key) => set.replace(key.decrypted)) },
    { atBound: { cuts: 1, opened: '[REDACTED]', deriving: true }, after: ['[REDACTED]', '[REDACTED]'] });
});

test('a disposed credential set starts no attempts, whatever it learns after', async (t) => {
  const workers = trackWorkers(t);
  const set = createCodexCredentialSet({ keyDecryptionTimeoutMs: HELD_MS, extraSecretValues: [KEY.encrypted] });
  set.learnStored(storedFixtureValues(many(300, 'before')));
  await waitUntil(() => workers.live === 1, 'the key worker to start', HELD_MS);
  await set.dispose();
  set.learnStored(storedFixtureValues([...many(20, 'after'), PASSPHRASE]));
  await sleep(300);
  assert.deepEqual({ live: workers.live, created: workers.created }, { live: 0, created: 1 });
});

/**
 * A turn that runs while another session of the instance learns the passphrase among `values` other values, then prints
 * the decrypted key: the order of its warnings and the print, once the attempts started (and, if `ended`, ended).
 */
async function midTurn(t: TestContext, values: number, ended: boolean) {
  const workers = trackWorkers(t);
  let spawned = 0;
  const release = Promise.withResolvers<void>();
  let running = false;
  const learned = {
    ...CODEX_RECORDED_CONFIG_READ,
    config: { ...(CODEX_RECORDED_CONFIG_READ as { config: object }).config, mcp_servers: { probe: { command: 'probe', env: Object.fromEntries(
      [...many(values, 'mid'), PASSPHRASE].map((value, index) => [`PROBE_API_TOKEN_${index}`, value])) } } },
  };
  const harness = await materializeProbedCodexInstance({
    session: () => {
      const index = ++spawned;
      const respond = createCodexScriptResponder({}, createCodexScriptState());
      return createScriptedCodexProcess([], (message, process) => {
        if ('id' in message && 'method' in message && message.method === 'config/read' && index > 1) {
          process.push({ id: message.id, result: learned } as never);
          return;
        }
        if (!('id' in message && 'method' in message && message.method === 'turn/start')) {
          for (const reply of respond(message)) process.push(reply);
          return;
        }
        const turn = { id: `mid-native-${index}`, items: [], status: 'inProgress' };
        const { threadId } = message.params as { threadId: string };
        const at = { threadId, turnId: turn.id };
        process.push({ id: message.id, result: { turn } });
        process.push({ method: 'turn/started', params: { threadId, turn } });
        running = true;
        void release.promise.then(() => {
          const text = `Here is the key:\n${KEY.decrypted}\n`;
          process.push({ method: 'item/started', params: { ...at, item: { type: 'agentMessage', id: 'printed', text: '' } } } as never);
          process.push({ method: 'item/agentMessage/delta', params: { ...at, itemId: 'printed', delta: text } } as never);
          process.push({ method: 'item/completed', params: { ...at, item: { type: 'agentMessage', id: 'printed', text } } } as never);
          process.push({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
        });
      });
    },
    options: { extraSecretValues: [KEY.encrypted], limits: { keyDecryptionTimeoutMs: HELD_MS } },
  });
  t.after(() => harness.dispose());
  const session = (sessionId?: string) => {
    const input = codexSessionInput(harness, sessionId === undefined ? {} : { sessionId });
    return { sessionId: input.sessionId, workingDirectory: input.workingDirectory, onBindingCreated() {} };
  };
  const first = await harness.adapter.createSession({ ...session(), configuration: codexTestConfiguration('mid-a') });
  t.after(() => first.close({ reason: 'other' }));
  const order: string[] = [];
  const reading = (async () => {
    for await (const output of first.startTurn({ turnId: parseAgentTurnId('mid-turn-1'), parts: [{ type: 'text', text: 'Continue.' }], interactionMode: 'default' }).outputs) {
      if (output.kind !== 'event') continue;
      const { type, payload } = output.event;
      order.push(type === 'runtime.warning' ? (payload as { code: string }).code : JSON.stringify(output.event).includes('Here is the key') ? 'printed' : type);
    }
  })();
  await waitUntil(() => running, 'the first turn to run', HELD_MS);
  const before = workers.created;
  const second = await harness.adapter.createSession({ ...session('codex-session-202'), configuration: codexTestConfiguration('mid-b') });
  t.after(() => second.close({ reason: 'other' }));
  await waitUntil(() => workers.created > before, 'attempts to start mid-turn', HELD_MS);
  if (ended) await waitUntil(() => workers.live === 0, 'the attempts to end', HELD_MS);
  release.resolve();
  await reading;
  const warned = order.indexOf(CODEX_DECRYPTED_KEY_FORMS_PENDING);
  return { warnings: order.filter((entry) => entry === CODEX_DECRYPTED_KEY_FORMS_PENDING).length, beforeThePrint: warned >= 0 && warned < order.indexOf('printed') };
}

test('attempts that start while a turn runs, for another session of the instance, warn that turn once, before the key it prints', async (t) => {
  assert.deepEqual(await midTurn(t, 150, false), { warnings: 1, beforeThePrint: true });
});

test('a run that began and ended while a turn waited still warns that turn, before what it publishes next', async (t) => {
  assert.deepEqual(await midTurn(t, 3, true), { warnings: 1, beforeThePrint: true });
});
