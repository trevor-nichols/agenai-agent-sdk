// ------------------------------------------------------------------------------------------------
//                unlockWorker.test.ts - One passphrase worker at a time, and none keeps Cursor's host alive
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import workerThreads from 'node:worker_threads';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { open, sessionInput } from './support.js';
import { pbkdf2EncryptedKey } from './support/expensiveKey.js';
import { authDataDir, authStore } from './support/mcpAuthStore.js';
import { compatibility } from './support/recordings.js';

const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const candidates = (count: number) => Array.from({ length: count }, (_, at) => `fixture-candidate-0000-worker-${at}`);

test('passphrase attempts run in one worker thread at a time, each starting after the last one exited', async (t) => {
  const Original = workerThreads.Worker;
  const events: string[] = [];
  let alive = 0;
  let mostAlive = 0;
  class Counted extends Original {
    constructor(...args: ConstructorParameters<typeof Original>) {
      super(...args);
      mostAlive = Math.max(mostAlive, ++alive);
      events.push('created');
      this.on('exit', () => { alive--; events.push('exited'); });
    }
  }
  workerThreads.Worker = Counted as typeof Original;
  syncBuiltinESMExports();
  t.after(() => { workerThreads.Worker = Original; syncBuiltinESMExports(); });
  // About 80 ms per attempt: the first run outlasts the session open whose store values queue a second.
  const sdk = createScriptedCursorSdk(compatibility);
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk,
    extraSecretValues: [pbkdf2EncryptedKey(ec, 'fixture-passphrase-0000-worker', 600_000), ...candidates(5)] });
  t.after(() => registry.dispose());
  await delay(50);
  await authStore(t, authDataDir(), 'worker-second-run', JSON.stringify({ server: { tokens: {
    access_token: 'test-value-0000-worker-second-access', token_type: 'Bearer' } } }));
  await instance.adapter.createSession(sessionInput);
  for (let waited = 0; (alive > 0 || events.length < 4) && waited < 10_000; waited += 20) await delay(20);
  assert.deepEqual(events, ['created', 'exited', 'created', 'exited']);
  assert.equal(mostAlive, 1);
});

test("an open instance's passphrase worker keeps nothing alive after a session closes mid-hold", () => {
  const url = (path: string) => new URL(path, import.meta.url).href;
  // A child host opens an instance, closes its session while a turn waits for attempts, and
  // returns without disposing the instance; every attempt costs about 1.4 s.
  const host = `
    const support = await import(${JSON.stringify(url('./support.ts'))});
    const { createScriptedCursorSdk } = await import(${JSON.stringify(url('../src/testing/index.ts'))});
    const { pbkdf2EncryptedKey } = await import(${JSON.stringify(url('./support/expensiveKey.ts'))});
    const { compatibility } = await import(${JSON.stringify(url('./support/recordings.ts'))});
    const { generateKeyPairSync } = await import('node:crypto');
    const key = pbkdf2EncryptedKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, 'fixture-passphrase-0000-host', 10_000_000);
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: [{ source: 'delta', payload: { type: 'text-delta', text: 'text' } }] });
    const { instance } = await support.open({ settingSources: [], sdk: async () => sdk, extraSecretValues: [key, ...${JSON.stringify(candidates(10))}] });
    const session = await instance.adapter.createSession(support.sessionInput);
    const outputs = support.collect(session.startTurn(support.turn).outputs).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.close({ reason: 'other' });
    await outputs;
    process.stdout.write(JSON.stringify(process.getActiveResourcesInfo()));`;
  const { AGEN_AI_CURSOR_FIXTURE_PID: _pid, ...env } = process.env;
  const started = performance.now();
  const output = execFileSync(process.execPath, ['--import', fileURLToPath(url('./support/isolatedHome.mjs')), '--import', 'tsx',
    '--input-type=module', '-e', host], { cwd: fileURLToPath(url('..')), env, encoding: 'utf8', timeout: 60_000 });
  const lived = performance.now() - started;
  // Only the host's own stdio pipes remain: no worker port and no waiter's timer.
  assert.deepEqual((JSON.parse(output) as string[]).filter((resource) => resource !== 'PipeWrap'), []);
  // At exit Node still finishes the one derivation in progress, never the rest.
  assert(lived < 9_000, `the host lived ${lived.toFixed(0)} ms`);
});
