// ------------------------------------------------------------------------------------------------
//                harnessProcess.test.ts - POSIX group teardown and stderr permissions
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';

import { startHarnessProcess } from '../../src/node/index.js';

const command = process.execPath;

async function firstLine(process: ReturnType<typeof startHarnessProcess>): Promise<string> {
  const reader = createInterface({ input: process.stdout });
  try {
    const line = await reader[Symbol.asyncIterator]().next();
    if (line.done) throw new Error('Fixture process closed without sending readiness.');
    return line.value;
  } finally {
    reader.close();
  }
}

test('termination signals the whole process group and joins the leader and its reaped grandchild', { timeout: 8_000 }, async (t) => {
  const harness = startHarnessProcess({
    command,
    args: ['-e', `
      const { spawn } = require('node:child_process');
      const grandchild = spawn(process.execPath, ['-e', ${JSON.stringify(`
        process.on('SIGTERM', () => process.exit(0));
        process.stdout.write('ready');
        setInterval(() => {}, 1000);
      `)}], { stdio: ['ignore', 'pipe', 'ignore'] });
      const wait = setInterval(() => {}, 1000);
      process.on('SIGTERM', () => {});
      grandchild.stdout.once('data', () => process.stdout.write(grandchild.pid + '\\n'));
      grandchild.once('exit', () => { clearInterval(wait); process.exit(0); });
    `],
    terminationGraceMs: 2_000,
  });
  t.after(() => harness.terminate());
  const grandchild = Number(await firstLine(harness));
  assert.ok(Number.isSafeInteger(grandchild) && grandchild > 0);
  assert.equal(process.kill(grandchild, 0), true);
  assert.equal(process.kill(-harness.pid, 0), true);

  await harness.terminate();
  assert.deepEqual(await harness.exited, { code: 0, signal: null });
  assert.throws(() => process.kill(grandchild, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(-harness.pid, 0), { code: 'ESRCH' });
});

test('termination escalates to SIGKILL when the harness ignores SIGTERM', { timeout: 8_000 }, async (t) => {
  const harness = startHarnessProcess({
    command,
    args: ['-e', "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);"],
    terminationGraceMs: 50,
  });
  t.after(() => harness.terminate());
  assert.equal(await firstLine(harness), 'ready');
  await harness.terminate();
  assert.deepEqual(await harness.exited, { code: null, signal: 'SIGKILL' });
});

test('ignored stderr is drained and records only the UTF-8 byte count', async (t) => {
  const harness = startHarnessProcess({
    command,
    args: ['-e', "process.stderr.write('error æ'.repeat(16_384), () => process.exit(0));"],
  });
  t.after(() => harness.terminate());
  assert.deepEqual(await harness.exited, { code: 0, signal: null });
  assert.equal(harness.stderrBytes(), 131_072);
  assert.equal('stderr' in harness, false);
  assert.equal('diagnostics' in harness, false);
});

test('stderr callback receives unmodified bytes including invalid UTF-8 and NUL', async (t) => {
  const bytes: Uint8Array[] = [];
  const harness = startHarnessProcess({
    command,
    args: ['-e', 'process.stderr.write(Buffer.from([0xff, 0, 0xc3, 0xa6]));'],
    stderr: (chunk) => { bytes.push(chunk); },
  });
  t.after(() => harness.terminate());
  assert.deepEqual(await harness.exited, { code: 0, signal: null });
  assert.deepEqual([...Buffer.concat(bytes)], [0xff, 0, 0xc3, 0xa6]);
  assert.equal(harness.stderrBytes(), 4);
});

test('an absent executable rejects only through the harness exit', async () => {
  const harness = startHarnessProcess({ command: '/provider-kit-fixture/missing', args: [] });
  await assert.rejects(harness.exited, { reasonCode: 'harness_process_spawn_failed' });
  await harness.terminate();
});

test('inherited stderr reaches the parent descriptor without a captured payload', () => {
  const moduleUrl = new URL('../../src/node/processes/harnessProcess.ts', import.meta.url).href;
  const result = spawnSync(command, ['--import', 'tsx', '--input-type=module', '-e', `
    import { startHarnessProcess } from ${JSON.stringify(moduleUrl)};
    const owned = startHarnessProcess({
      command: process.execPath, args: ['-e', "process.stderr.write('inherited æ')"], stderr: 'inherit',
    });
    await owned.exited;
    process.stdout.write(String(owned.stderrBytes()));
    await owned.terminate();
  `], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, 'inherited æ');
  assert.equal(result.stdout, '0');
});

test('a failing stderr callback terminates its child and rejects without exposing callback text', { timeout: 8_000 }, async (t) => {
  const harness = startHarnessProcess({
    command,
    args: ['-e', "process.stderr.write('fixture'); setInterval(() => {}, 1000);"],
    stderr: () => { throw new Error('private callback failure'); },
    terminationGraceMs: 100,
  });
  t.after(() => harness.terminate());
  await assert.rejects(harness.exited, { name: 'HarnessProcessError', reasonCode: 'harness_stderr_callback_failed' });
  await harness.terminate();
  assert.throws(() => process.kill(harness.pid, 0), { code: 'ESRCH' });
});
