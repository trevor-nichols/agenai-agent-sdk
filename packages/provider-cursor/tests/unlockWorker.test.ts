// ------------------------------------------------------------------------------------------------
//                unlockWorker.test.ts - One passphrase worker at a time, and none keeps Cursor's host alive
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import workerThreads from 'node:worker_threads';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { open, sessionInput } from './support.js';
import { pbkdf2EncryptedKey } from './support/expensiveKey.js';
import { authDataDir, authStore } from './support/mcpAuthStore.js';
import { compatibility } from './support/recordings.js';
import { gateUnlockRuns } from './support/unlockGate.js';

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
  // The first run holds its first attempt, so it is still running when the session open's store values queue a second.
  const key = pbkdf2EncryptedKey(ec, 'fixture-passphrase-0000-worker', 100_000);
  const runs = gateUnlockRuns(t, { key });
  const sdk = createScriptedCursorSdk(compatibility);
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk, extraSecretValues: [key, ...candidates(5)] });
  t.after(() => registry.dispose());
  await runs.held;
  await authStore(t, authDataDir(), 'worker-second-run', JSON.stringify({ server: { tokens: {
    access_token: 'test-value-0000-worker-second-access', token_type: 'Bearer' } } }));
  await instance.adapter.createSession(sessionInput);
  runs.release();
  await (await runs.run(1)).ended;
  assert.deepEqual(events, ['created', 'exited', 'created', 'exited']);
  assert.equal(mostAlive, 1);
});

test("an open instance's passphrase worker keeps nothing alive after a session closes mid-hold", () => {
  const url = (path: string) => new URL(path, import.meta.url).href;
  // A child host opens an instance, closes its session while a turn waits for attempts, and returns
  // without disposing the instance. Its first attempt never ends, so the host can exit only without them.
  const host = `
    const support = await import(${JSON.stringify(url('./support.ts'))});
    const { createScriptedCursorSdk } = await import(${JSON.stringify(url('../src/testing/index.ts'))});
    const { pbkdf2EncryptedKey } = await import(${JSON.stringify(url('./support/expensiveKey.ts'))});
    const { gateUnlockRuns } = await import(${JSON.stringify(url('./support/unlockGate.ts'))});
    const { compatibility } = await import(${JSON.stringify(url('./support/recordings.ts'))});
    const { generateKeyPairSync } = await import('node:crypto');
    const key = pbkdf2EncryptedKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, 'fixture-passphrase-0000-host', 100_000);
    const runs = gateUnlockRuns({ after() {} }, { key });
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: [{ source: 'delta', payload: { type: 'text-delta', text: 'text' } }] });
    const { instance } = await support.open({ settingSources: [], sdk: async () => sdk, extraSecretValues: [key, ...${JSON.stringify(candidates(10))}] });
    const session = await instance.adapter.createSession(support.sessionInput);
    const outputs = session.startTurn(support.turn).outputs[Symbol.asyncIterator]();
    // A turn publishes turn.started, then starts waiting for the attempts in the same step.
    for (let next = await outputs.next(); !next.done && next.value.event?.type !== 'turn.started'; next = await outputs.next());
    await runs.held;
    await session.close({ reason: 'other' });
    while (!(await outputs.next().catch(() => ({ done: true }))).done);
    // File reads still settling (the store reads the close started, tsx's cache upkeep) end on their own.
    while (process.getActiveResourcesInfo().some((resource) => resource.startsWith('FSReq'))) await new Promise((resolve) => setImmediate(resolve));
    process.stdout.write(JSON.stringify(process.getActiveResourcesInfo()));`;
  const { AGEN_AI_CURSOR_FIXTURE_PID: _pid, ...env } = process.env;
  const output = execFileSync(process.execPath, ['--import', fileURLToPath(url('./support/isolatedHome.mjs')), '--import', 'tsx',
    '--input-type=module', '-e', host], { cwd: fileURLToPath(url('..')), env, encoding: 'utf8', timeout: 60_000 });
  // Only the host's own stdio pipes remain: no worker port and no waiter's timer.
  assert.deepEqual((JSON.parse(output) as string[]).filter((resource) => resource !== 'PipeWrap'), []);
});
