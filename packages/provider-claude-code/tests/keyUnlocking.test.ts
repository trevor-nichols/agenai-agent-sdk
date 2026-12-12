// ------------------------------------------------------------------------------------------------
//                keyUnlocking.test.ts - Passphrase attempts never on the event loop, never dropped (checklist 6)
// ------------------------------------------------------------------------------------------------
// An encrypted key whose passphrase the provider protects is protected decrypted. Each attempt to open
// an scrypt key derives a key, tens of milliseconds: tried with many protected values on the event loop,
// as a synchronous loop does, they freeze the process and eat a read's deadline. Attempts run in a
// worker once the reads have learned, under their own bound; a bound that runs out warns and keeps its
// attempts for the next run; a turn starting while attempts are pending warns.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';

import { claudeCodeLearnedText } from '../src/node/credentialVariables.js';
import { createClaudeCodeKeyUnlocker, type ClaudeCodeKeyUnlocker } from '../src/node/keyUnlocking.js';
import { echoing, keyedTurn } from './support/ambientTurns.js';
import { approve, openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './support/harness.js';
import { gateKeyRuns } from './support/keyRunGate.js';
import { scryptEncrypted, scryptKey } from './support/scryptKey.js';

const PASSPHRASE = 'fake-scrypt-passphrase-0001';
const others = (count: number) => Array.from({ length: count }, (_, index) => `fake-protected-value-${String(index).padStart(4, '0')}`);
const lines = (pem: string) => pem.split('\n').filter((line) => line.length >= 16 && !line.startsWith('-----'));

/** The longest the event loop went without a turn while `work` ran. */
async function stall<T>(work: () => Promise<T>): Promise<Readonly<{ value: T; stalledMs: number }>> {
  let last = performance.now();
  let stalledMs = 0;
  const ticker = setInterval(() => {
    stalledMs = Math.max(stalledMs, performance.now() - last);
    last = performance.now();
  }, 5);
  try {
    const value = await work();
    stalledMs = Math.max(stalledMs, performance.now() - last);
    return { value, stalledMs };
  } finally {
    clearInterval(ticker);
  }
}

/**
 * `wait`, with a referenced timer of the test's own: the unlocker's worker and bound are unreferenced by design (a run never keeps a
 * program alive), so without one Node 22 finds this file's event loop empty while a run works, and cancels the test. Past `limitMs` the
 * wait fails, naming what never came.
 */
async function within<T>(wait: Promise<T>, limitMs: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([wait, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} within ${limitMs} ms`)), limitMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The current run ended: at its bound `boundMs` at the latest, once its worker has exited after the key it was deriving. */
const settled = (unlocker: ClaudeCodeKeyUnlocker, boundMs: number) => within(unlocker.settled(), boundMs + 5_000, 'the run did not end');

test('forty protected values tried on an scrypt key never stall the event loop, and the key is learned decrypted in every printed form', { timeout: 60_000 }, async (t) => {
  // The run has no bound, so it ends with its attempts. At N = 4,096 forty attempts on the event loop would still hold it far past the limit.
  gateKeyRuns(t);
  const key = scryptKey(PASSPHRASE, 4_096);
  const learned = new Set<string>();
  const unlocker = createClaudeCodeKeyUnlocker({ learn: (values) => { for (const value of values) learned.add(claudeCodeLearnedText(value)); }, boundMs: 30_000 });
  const { stalledMs } = await stall(async () => {
    unlocker.offer(key.encrypted, [...others(40), PASSPHRASE]);
    unlocker.run();
    await settled(unlocker, 30_000);
  });
  assert.ok(stalledMs < 150, `the event loop stalled ${Math.round(stalledMs)} ms`);
  for (const form of [key.pkcs8, key.pkcs1]) {
    assert.ok(learned.has(form) && learned.has(JSON.stringify(form).slice(1, -1)), 'its PKCS#8 and PKCS#1 forms, and each as JSON writes it');
  }
  assert.equal(unlocker.pending(), false);
});

test('a run its bound cuts off warns and keeps every attempt it did not finish: a later run tries them, none is dropped', { timeout: 60_000 }, async (t) => {
  const key = scryptKey(PASSPHRASE);
  const learned = new Set<string>();
  let expired = 0;
  // Each run's bound fires as its worker answers a sixth attempt, whatever scrypt costs: five answers reach the unlocker.
  const gated = gateKeyRuns(t, () => ({ cutAfter: 5 }));
  const unlocker = createClaudeCodeKeyUnlocker({ learn: (values) => { for (const value of values) learned.add(claudeCodeLearnedText(value)); }, expired: () => { expired += 1; },
    boundMs: 120 });
  unlocker.offer(key.encrypted, [...others(30), PASSPHRASE]);
  unlocker.run();
  await settled(unlocker, 120);
  assert.deepEqual([expired, unlocker.pending(), learned.has(key.pkcs8)], [1, true, false], 'cut off, warned, and still pending');
  let runs = 1;
  while (unlocker.pending() && runs < 100) {
    unlocker.run();
    await settled(unlocker, 120);
    runs += 1;
  }
  assert.ok(runs > 2 && learned.has(key.pkcs8) && learned.has(key.pkcs1), `opened in a later run (${runs} runs)`);
  // Each of the 31 attempts reached the unlocker once, in order: six runs cut after five, then the passphrase.
  assert.deepEqual([gated.map((run) => run.delivered()), expired], [[5, 5, 5, 5, 5, 5, 1], 6]);
});

test('a run its bound cuts off keeps every key it already opened protected: of two keys, the opened one stays learned and the other is retried', { timeout: 60_000 }, async (t) => {
  const second = 'fake-scrypt-passphrase-0002';
  const [opened, waiting] = [scryptKey(PASSPHRASE), scryptKey(second)];
  const learned = new Set<string>();
  let expired = 0;
  // One key opens on its first candidate; the first run's bound fires during the other key's first attempt, and no later run has one.
  const gated = gateKeyRuns(t, (index) => (index === 0 ? { cutAfter: 1 } : {}));
  const unlocker = createClaudeCodeKeyUnlocker({ learn: (values) => { for (const value of values) learned.add(claudeCodeLearnedText(value)); }, expired: () => { expired += 1; },
    boundMs: 1_500 });
  unlocker.offer(opened.encrypted, [PASSPHRASE]);
  unlocker.offer(waiting.encrypted, [...others(5), second]);
  unlocker.run();
  await settled(unlocker, 1_500);
  assert.equal(expired, 1, 'the bound cut the run short');
  assert.ok(learned.has(opened.pkcs8) && learned.has(opened.pkcs1), 'the key opened before the bound stays protected');
  assert.deepEqual([learned.has(waiting.pkcs8), unlocker.pending()], [false, true], 'the other key is still to be tried');
  let runs = 1;
  while (unlocker.pending() && runs < 100) {
    unlocker.run();
    await settled(unlocker, 1_500);
    runs += 1;
  }
  assert.ok(learned.has(waiting.pkcs8) && learned.has(waiting.pkcs1), `the other key opened in a later run (${runs} runs)`);
  assert.deepEqual(gated.map((run) => run.delivered()), [1, 6], 'the attempt the bound cut off was tried again, once');
});

test('an scrypt key declared with many values neither freezes the instance nor holds back the turn; the turn warns while it is opened', { timeout: 120_000 }, async (t) => {
  const key = scryptKey(PASSPHRASE);
  const home = await temporaryDirectory(t);
  const { value: turn, stalledMs } = await stall(async () => {
    const { instance, directory } = await openTestInstance(t, [echoing('Paris.')], { extraSecretValues: [key.encrypted, ...others(60), PASSPHRASE],
      env: { PATH: '/usr/bin:/bin', HOME: home } });
    const { session } = await openTestSession(instance, directory);
    const record = await runTestTurn(session as never, 'Go.', () => undefined);
    await session.close({ reason: 'shutdown' });
    return record;
  });
  assert.ok(stalledMs < 250, `the event loop stalled ${Math.round(stalledMs)} ms`);
  const types = turn.events.map((event: { type: string; payload: unknown }) => (event.type === 'runtime.warning' ? (event.payload as { code: string }).code : event.type));
  const warned = types.indexOf('claude_code_key_forms_pending');
  const output = types.findIndex((type: string) => type.startsWith('item.'));
  assert.ok(warned >= 0 && (output < 0 || warned < output), `the turn warns before any output that could hold the key: ${types.join(', ')}`);
});

test('once opened, a declared scrypt key is protected decrypted as `openssl pkey -passin` and `openssl rsa -passin` print it', { timeout: 120_000 }, async (t) => {
  const key = scryptKey(PASSPHRASE);
  const printed = `${key.pkcs8}${key.pkcs1}`;
  const run = await keyedTurn(t, `printed ${printed} end`, await temporaryDirectory(t), {}, { extraSecretValues: [key.encrypted, ...others(10), PASSPHRASE] });
  assert.deepEqual(lines(printed).filter((line) => run.text.includes(line)), []);
});

test('one run at a time: a run cut off mid-derivation ends only once its worker has exited, and no new run starts before', { timeout: 60_000 }, async (t) => {
  const key = scryptKey(PASSPHRASE);
  // The cutoff, seen as it happens: the run's bound has run out and it terminates its worker, whose exit (after the key it derives in
  // native code, which terminating it cannot interrupt) only a later pass of the event loop can see, whatever the host's speed.
  const terminate = Worker.prototype.terminate;
  let exited = false;
  const cutOff = new Promise<void>((resolve) => {
    t.mock.method(Worker.prototype, 'terminate', function (this: Worker) {
      this.once('exit', () => { exited = true; });
      resolve();
      return terminate.call(this);
    });
  });
  const unlocker = createClaudeCodeKeyUnlocker({ learn: () => undefined, boundMs: 30 });
  unlocker.offer(key.encrypted, [...others(20), PASSPHRASE]);
  unlocker.run();
  await within(cutOff, 5_000, 'the run was not cut off');
  for (let attempt = 0; attempt < 5; attempt += 1) unlocker.run();
  assert.deepEqual([unlocker.started(), exited], [1, false], 'no second run while the first worker has not exited');
  await settled(unlocker, 30);
  assert.equal(exited, true, 'the run ended once its worker had exited');
  unlocker.run();
  assert.equal(unlocker.started(), 2, 'the next run starts once it has');
  unlocker.dispose();
  await settled(unlocker, 30);
});

test('dispose stops the worker and learns nothing more', { timeout: 60_000 }, async () => {
  const key = scryptKey(PASSPHRASE);
  const learned: string[] = [];
  const unlocker = createClaudeCodeKeyUnlocker({ learn: (values) => { learned.push(...values.map(claudeCodeLearnedText)); }, boundMs: 30_000 });
  unlocker.offer(key.encrypted, [...others(50), PASSPHRASE]);
  unlocker.run();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const disposed = Date.now();
  unlocker.dispose();
  await settled(unlocker, 30_000);
  assert.ok(Date.now() - disposed < 1_000, 'the run ended at dispose, not after its attempts');
  assert.deepEqual([learned, unlocker.pending()], [[], false]);
});

test('a run never keeps the process alive: a program that ends with attempts left exits at once', { timeout: 60_000 }, async (t) => {
  const directory = await temporaryDirectory(t);
  const script = join(directory, 'unlocking.mts');
  await writeFile(script, [
    `import { createClaudeCodeKeyUnlocker } from ${JSON.stringify(join(process.cwd(), 'src/node/keyUnlocking.ts'))};`,
    `import { scryptKey } from ${JSON.stringify(join(process.cwd(), 'tests/support/scryptKey.ts'))};`,
    "const key = scryptKey('fake-scrypt-passphrase-0001');",
    'const unlocker = createClaudeCodeKeyUnlocker({ learn: () => undefined, boundMs: 60_000 });',
    "unlocker.offer(key.encrypted, Array.from({ length: 300 }, (_, index) => `fake-protected-value-${index}`));",
    'unlocker.run();',
    "await new Promise((resolve) => setTimeout(resolve, 200));",
    "process.stdout.write(`started ${unlocker.started()} pending ${unlocker.pending()}\\n`);",
  ].join('\n'));
  const started = Date.now();
  const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') } });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  assert.equal(output.trim(), 'started 1 pending true', 'it exited with the run still working');
  assert.equal(code, 0);
  assert.ok(Date.now() - started < 6_000, `exited after ${Date.now() - started} ms; 300 attempts take about 12 s`);
});

test('a turn during which a reload finds an encrypted key, and attempts start, warns in that turn', { timeout: 120_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const keyPath = join(home, 'keys', 'client.pem');
  const { privateKey } = await import('node:crypto').then(({ generateKeyPairSync }) => generateKeyPairSync('rsa', { modulusLength: 2048 }));
  const fixture = (await import('@agen-ai/provider-claude-code/testing')).loadClaudeCodeFixture('native-turn');
  const prompt = fixture.events.findIndex((event) => event.kind === 'client' && event.action === 'push_user');
  const { instance, directory } = await openTestInstance(t, [fixture], { env: { PATH: '/usr/bin:/bin', HOME: home,
    CLAUDE_CODE_CLIENT_KEY: keyPath, CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: PASSPHRASE } }, {
    // Written once the prompt has gone out: the turn's own read did not find it, and the init frame's reload does.
    onDelivered: (index) => { if (index === prompt + 1) writeFileSync(keyPath, scryptEncrypted(privateKey, PASSPHRASE)); },
  });
  await (await import('node:fs/promises')).mkdir(join(home, 'keys'), { recursive: true });
  const { session } = await openTestSession(instance, directory);
  const execution = session.startTurn({ turnId: (await import('@agen-ai/agent-protocol')).parseAgentTurnId('turn-1'), interactionMode: 'default',
    parts: [{ type: 'text', text: 'Go.' }] } as never);
  const codes: string[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    if (output.event.type === 'runtime.warning') codes.push((output.event.payload as { code: string }).code);
    if (output.event.type === 'request.opened') {
      const request = output.event.payload.request;
      setTimeout(() => { void execution.resolveRequest({ resolution: approve('allow-once')(request)! }); }, 300);
    }
  }
  await session.close({ reason: 'shutdown' });
  assert.ok(codes.includes('claude_code_key_forms_pending'), JSON.stringify(codes));
});
