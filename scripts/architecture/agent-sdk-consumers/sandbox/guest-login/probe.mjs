// ------------------------------------------------------------------------------------------------
//                probe.mjs - Offline Codex credential layout observation - Node filesystem metadata
// ------------------------------------------------------------------------------------------------

import { lstat, readdir, readlink } from 'node:fs/promises';
import { join } from 'node:path';

// Only after the native process has stopped. Never traverse entries or collect their contents.
export async function isolatedStore(directory, phase = 'ready') {
  const owner = await lstat(directory);
  if (!owner.isDirectory() || owner.uid !== process.getuid() || owner.gid !== process.getgid()
    || (owner.mode & 0o7777) !== 0o700) return false;
  const names = await readdir(directory);
  if (phase === 'blocked') {
    if (names.length !== 1 || names[0] !== 'auth.json.lock') return false;
  } else if (!names.includes('auth.json') || names.some((name) => name !== 'auth.json' && name !== 'auth.json.lock')) return false;
  for (const name of names) {
    const file = await lstat(join(directory, name));
    if (!file.isFile() || file.nlink !== 1 || file.uid !== owner.uid || file.gid !== owner.gid
      || (file.mode & 0o7777) !== 0o600 || (name === 'auth.json' ? file.size === 0 : file.size !== 0)) return false;
  }
  return true;
}

export async function linkedStore(home, directory) {
  const link = join(home, 'auth.json');
  return (await lstat(link)).isSymbolicLink() && await readlink(link) === join(directory, 'auth.json')
    && await isolatedStore(directory);
}
