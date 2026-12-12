// ------------------------------------------------------------------------------------------------
//                keyHelper.test.ts - The process that opens encrypted keys: one at a time, stopped on dispose, holding nothing open (review 26 B, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { OPENCODE_KEY_HELPER } from '../src/node/keyOpening.js';
import { endlessEncryptedKey, scryptEncryptedKey } from './support/scryptKey.js';

const PASSPHRASE = 'test-value-0000-scrypt-passphrase';
const many = (count: number) => Array.from({ length: count }, (_, i) => `test-value-0000-${String(i).padStart(4, '0')}-${randomBytes(6).toString('hex')}`);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const guardOf = (declared: readonly string[], keyOpeningMs: number) => createOpenCodeCredentialGuard(
  parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }), declared, { keyOpeningMs });
/** The key helpers running now, as `[pid, parent]`. */
const helpers = () => execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')
  .filter((line) => line.includes(OPENCODE_KEY_HELPER)).map((line) => line.trim().split(/\s+/u).slice(0, 2).map(Number) as [number, number]);
const mine = (parent = process.pid) => helpers().filter(([, ppid]) => ppid === parent).map(([pid]) => pid);
async function until(check: () => boolean, ms: number) {
  for (const started = Date.now(); !check() && Date.now() - started < ms;) await sleep(25);
  return check();
}

test('a round in progress ends with the guard: its helper stops on dispose, and no later round starts', { timeout: 30_000 }, async () => {
  const guard = guardOf([scryptEncryptedKey(PASSPHRASE).pem, ...many(300), PASSPHRASE], 60_000);
  assert.ok(await until(() => mine().length === 1, 5_000), 'the round\'s helper runs');
  guard.dispose();
  assert.ok(await until(() => mine().length === 0, 1_000), 'the helper stopped on dispose');
  await sleep(1_000);
  assert.deepEqual({ helpers: mine(), pending: guard.keysPending() }, { helpers: [], pending: false });
});

test('a derivation that never fits its bound runs in one helper at a time, retried in the background at growing waits, and stops on dispose',
  { timeout: 30_000 }, async () => {
  const guard = guardOf([endlessEncryptedKey(), 'test-value-0000-endless-candidate'], 300);
  const counts: number[] = [];
  const seen = new Set<number>();
  for (const started = Date.now(); Date.now() - started < 3_000;) {
    const running = mine();
    counts.push(running.length);
    for (const pid of running) seen.add(pid);
    await sleep(50);
  }
  assert.ok(Math.max(...counts) === 1, `at most one helper at a time, seen ${Math.max(...counts)}`);
  // Rounds of 300 ms that try nothing wait 500 ms, then 1 s, then 2 s: three in three seconds, never one every 550 ms.
  assert.ok(seen.size >= 2 && seen.size <= 3, `the candidate is tried again, ever less often: ${seen.size} helpers in 3 s`);
  assert.equal(guard.keysPending(), true);
  guard.dispose();
  assert.ok(await until(() => mine().length === 0, 1_000), 'the helper stopped on dispose');
  await sleep(1_500);
  assert.deepEqual(mine(), []);
});

test('a process whose guard is still opening a key exits promptly once its own work is done, a derivation pending, and its helper with it', { timeout: 60_000 }, async () => {
  const source = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
  // The process waits for the round's helper, then leaves nothing but the round itself to keep it.
  const script = `import { execFileSync } from 'node:child_process';
import { createOpenCodeCredentialGuard } from ${source('../src/node/credentials.ts')};
import { parseOpenCodeInstanceConfiguration } from ${source('../src/node/instanceConfiguration.ts')};
import { OPENCODE_KEY_HELPER } from ${source('../src/node/keyOpening.ts')};
import { endlessEncryptedKey } from ${source('./support/scryptKey.ts')};
// A derivation that never ends posts nothing: only the helper's own watch on this process can end it.
createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env: {} }),
  [endlessEncryptedKey(), 'test-value-0000-exit-pass'], { keyOpeningMs: 60000 });
const helper = () => execFileSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\\n')
  .find((line) => line.includes(OPENCODE_KEY_HELPER) && Number(line.trim().split(/\\s+/u)[1]) === process.pid);
const waiting = setInterval(() => {
  const found = helper();
  if (!found) return;
  clearInterval(waiting);
  process.stdout.write('helper ' + found.trim().split(/\\s+/u)[0] + '\\n');
}, 25);`;
  const guard = fileURLToPath(new URL('./support/isolatedHome.mjs', import.meta.url));
  const child = spawn(process.execPath, ['--import', guard, '--import', 'tsx', '--input-type=module', '-e', script],
    { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], cwd: fileURLToPath(new URL('..', import.meta.url)) });
  let [helper, reported, stderr] = [0, 0, ''];
  child.stdout.on('data', (chunk: Buffer) => {
    const found = /helper (\d+)/u.exec(chunk.toString());
    if (found) [helper, reported] = [Number(found[1]), performance.now()];
  });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
  const code = await Promise.race([closed, sleep(15_000).then(() => 'lingering' as const)]);
  const lingered = performance.now() - reported;
  try {
    assert.notEqual(code, 'lingering', 'the process never exited once its own work was done');
    assert.equal(code, 0, stderr);
    assert.ok(helper > 0, 'the round\'s helper ran');
    assert.ok(lingered < 1_000, `the process lingered ${Math.round(lingered)} ms once its own work was done`);
    assert.ok(await until(() => !helpers().some(([pid]) => pid === helper), 2_000), 'the helper ended with its process');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (helper > 0 && helpers().some(([pid]) => pid === helper)) process.kill(helper, 'SIGKILL');
  }
});
