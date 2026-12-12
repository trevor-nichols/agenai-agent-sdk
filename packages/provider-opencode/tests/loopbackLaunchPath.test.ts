// ------------------------------------------------------------------------------------------------
//                loopbackLaunchPath.test.ts - Item 12: a launch's PATH from what it bound, and only the listed system trees bound (Codex's review 36 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { launchLoopbackOnly, sandboxArgs } from './support/loopbackLaunch.js';
import { changedSince, systemWalk, type HostPath } from './support/loopbackSystem.js';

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

test('a resolver file that is a link (systemd-resolved\'s, into /run) stays /etc\'s link; a container\'s own /etc files are bound again, '
  + 'and a merged-/usr link is made again as the link it is', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lb-path-'));
  try {
    // GitHub's ubuntu-24.04, as a launch's check describes it, and a container's, whose resolv.conf is a file Docker mounts.
    const github: Record<string, HostPath> = { '/usr': { kind: 'directory' }, '/etc': { kind: 'directory' }, '/bin': { kind: 'link', link: 'usr/bin' },
      '/etc/hosts': { kind: 'file' }, '/etc/hostname': { kind: 'file' }, '/etc/resolv.conf': { kind: 'link', link: '../run/systemd/resolve/stub-resolv.conf' } };
    const etc = (host: Record<string, HostPath>) => {
      const args = sandboxArgs(directory, [], [], [], host);
      return args.flatMap((arg, at) => (arg === '--ro-bind-try' && args[at + 1]!.startsWith('/etc/') ? [args[at + 1]!] : []));
    };
    assert.deepEqual(etc(github), ['/etc/hosts', '/etc/hostname']);
    assert.deepEqual(etc({ ...github, '/etc/resolv.conf': { kind: 'file' } }), ['/etc/hosts', '/etc/resolv.conf', '/etc/hostname']);
    const args = sandboxArgs(directory, [], [], [], github);
    assert.equal(args.findIndex((arg, at) => arg === '--symlink' && args[at + 1] === 'usr/bin' && args[at + 2] === '/bin') >= 0, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the trees a launch binds are walked as this machine has them, though the home guard answers /etc from a throwaway root: '
  + '/etc is walked for sockets with /usr', { skip }, () => {
  assert.equal(existsSync('/etc'), false, 'the home guard answers /etc from its throwaway root');
  const walk = systemWalk();
  assert.deepEqual([walk.view['/etc'], walk.walked.includes('/usr'), walk.walked.includes('/etc')], [{ kind: 'directory' }, true, true]);
});

test('a system path that is not as the walk found it refuses the launch: a root made a directory since, a link retargeted, a '
  + 'resolver made a link', () => {
  const walked: Record<string, HostPath> = { '/usr': { kind: 'directory' }, '/etc': { kind: 'directory' }, '/sys': { kind: 'directory' },
    '/bin': { kind: 'link', link: 'usr/bin' }, '/sbin': { kind: 'link', link: 'usr/sbin' }, '/lib': { kind: 'link', link: 'usr/lib' },
    '/lib32': { kind: 'file' }, '/lib64': { kind: 'link', link: 'usr/lib64' }, '/libx32': { kind: 'absent' }, '/etc/hosts': { kind: 'file' },
    '/etc/resolv.conf': { kind: 'file' }, '/etc/hostname': { kind: 'file' } };
  assert.equal(changedSince(walked, walked), undefined);
  assert.equal(changedSince(walked, { ...walked, '/lib32': { kind: 'directory' } }),
    '/lib32 is a directory, but was a file when the system trees were walked');
  assert.equal(changedSince(walked, { ...walked, '/bin': { kind: 'link', link: '/opt/bin' } }),
    '/bin is a link to /opt/bin, but was a link to usr/bin when the system trees were walked');
  assert.equal(changedSince(walked, { ...walked, '/etc/resolv.conf': { kind: 'link', link: '../run/systemd/resolve/stub-resolv.conf' } }),
    '/etc/resolv.conf is a link to ../run/systemd/resolve/stub-resolv.conf, but was a file when the system trees were walked');
});
