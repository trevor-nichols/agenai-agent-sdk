// ------------------------------------------------------------------------------------------------
//                loopbackLaunchPath.test.ts - Item 12: a launch's PATH from what it bound, and only the listed system trees bound (Codex's review 36 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { launchLoopbackOnly, sandboxArgs } from './support/loopbackLaunch.js';

const skip = process.platform === 'linux' ? false : 'the bwrap launcher is Linux\'s';
const SYSTEM_PATH = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];

test('a launch finds programs only where it bound them: its installs\' own directories, then the system\'s, never the caller\'s PATH', { skip, timeout: 30_000 }, async () => {
  const launch = launchLoopbackOnly(process.execPath, ['-e', 'process.stdout.write(process.env.PATH ?? "")'],
    { env: { PATH: `/caller/bin:/opt/caller/tools:${process.env.PATH ?? '/usr/bin'}`, HOME: process.env.HOME! }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  launch.child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
  await new Promise((resolve) => launch.child.once('exit', resolve));
  const installs = [...new Set([dirname(process.execPath), dirname(realpathSync(process.execPath))])];
  assert.deepEqual(out.split(':'), [...new Set([...installs, ...SYSTEM_PATH])]);
});

test('the system trees a launch binds are its list: never the host\'s /run, /var/run, /tmp, /var/tmp or /dev/shm, its /tmp, /var/tmp and /dev its own', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lb-path-'));
  try {
    const args = sandboxArgs(directory, [], []);
    // The launch's own directory, made fresh wherever the temporary root is, is the one writable tree it brings.
    const bound = args.flatMap((arg, at) => (['--bind', '--ro-bind', '--ro-bind-try'].includes(arg) && args[at + 1] !== directory ? [args[at + 1]!] : []));
    for (const host of ['/run', '/var/run', '/tmp', '/var/tmp', '/dev', '/dev/shm']) {
      assert.ok(!bound.some((source) => source === host || source.startsWith(`${host}/`)), `${host} is not bound from the host: ${JSON.stringify(bound)}`);
    }
    const own = (flag: string, path: string) => args.some((arg, at) => arg === flag && args[at + 1] === path);
    assert.deepEqual([own('--tmpfs', '/tmp'), own('--tmpfs', '/var/tmp'), own('--dev', '/dev')], [true, true, true]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
