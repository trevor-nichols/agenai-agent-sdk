// ------------------------------------------------------------------------------------------------
//                store.ts - Fresh guest filesystem, native auth link and child environment
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, opendir, readlink, symlink, writeFile } from 'node:fs/promises';

import { codexHome, GuestFailure, home, requireGuest, workspace, type Purpose } from './contract.js';

const account = '/account';
const credential = account + '/auth.json';
const link = codexHome + '/auth.json';
const marker = '.agenai-smoke';

export function nativeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = {
    HOME: home, CODEX_HOME: codexHome, TMPDIR: '/tmp', PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  };
  const relay = 'http://127.0.0.1:3128';
  const loopback = '127.0.0.1,localhost';
  const proxy = {
    HTTPS_PROXY: relay, HTTP_PROXY: relay, NO_PROXY: loopback,
    https_proxy: relay, http_proxy: relay, no_proxy: loopback,
  };
  const proxied = Object.keys(proxy).some((name) => env[name] !== undefined);
  if (proxied) {
    requireGuest(Object.entries(proxy).every(([name, value]) => env[name] === value), 'unavailable');
    Object.assign(child, proxy);
  }
  requireGuest(Object.keys(env).every((name) => Object.hasOwn(child, name) && name !== 'CODEX_HOME'
    || name === 'HOSTNAME' || name === 'PWD'), 'unavailable');
  requireGuest(env.HOME === home && env.PATH === child.PATH && env.TMPDIR === child.TMPDIR, 'unavailable');
  return child;
}

async function privateDirectory(path: string) {
  const stat = await lstat(path);
  requireGuest(stat.isDirectory() && stat.uid === process.getuid?.() && stat.gid === process.getgid?.()
    && (stat.mode & 0o7777) === 0o700, 'invalid_layout');
}

async function onlyEntries(path: string, required: readonly string[], optional: readonly string[] = []) {
  const missing = new Set(required);
  for await (const entry of await opendir(path)) {
    requireGuest(missing.delete(entry.name) || optional.includes(entry.name), 'invalid_layout');
  }
  requireGuest(!missing.size, 'invalid_layout');
}

// Never read or copy the credentials. Native logout alone may unlink the disposable path.
async function checkStore(state: 'empty' | 'ready' | 'logout') {
  await privateDirectory(home);
  await privateDirectory(codexHome);
  await privateDirectory(account);
  const target = await readlink(link).catch((error: NodeJS.ErrnoException) => {
    if (state === 'logout' && error.code === 'ENOENT') return undefined;
    throw error;
  });
  requireGuest(target === credential || state === 'logout' && target === undefined, 'invalid_layout');
  await onlyEntries(account, state === 'ready' ? ['auth.json'] : [], state === 'logout' ? ['auth.json', 'auth.json.lock'] : ['auth.json.lock']);
  for (const name of ['auth.json', 'auth.json.lock']) {
    const stat = await lstat(account + '/' + name).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' && (name === 'auth.json.lock' || state !== 'ready')) return undefined;
      throw error;
    });
    if (stat) requireGuest(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid?.()
      && stat.gid === process.getgid?.() && (stat.mode & 0o7777) === 0o600
      && (name === 'auth.json' ? stat.size > 0 : stat.size === 0), 'invalid_layout');
  }
}

export async function verifyStore(state: 'empty' | 'ready' | 'logout') {
  try {
    await checkStore(state);
  } catch {
    throw new GuestFailure('invalid_layout');
  }
}

export async function openStore(purpose: Purpose) {
  try {
    requireGuest(process.platform === 'linux' && process.getuid?.() && process.getgid?.() && process.cwd() === workspace);
    process.umask(0o077);
    await privateDirectory(home);
    await onlyEntries(home, []);
    await onlyEntries(workspace, []);
    await mkdir(codexHome, { mode: 0o700 });
    await symlink(credential, link);
    await verifyStore(purpose === 'login' ? 'empty' : 'ready');
    if (purpose === 'work') {
      await writeFile(workspace + '/' + marker, randomUUID(), { flag: 'wx', mode: 0o600 });
    }
    return async () => {
      await verifyStore(purpose === 'logout' ? 'logout' : 'ready');
      await onlyEntries(workspace, purpose === 'work' ? [marker] : []);
    };
  } catch {
    throw new GuestFailure('invalid_layout');
  }
}
