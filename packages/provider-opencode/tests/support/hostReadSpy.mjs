// ------------------------------------------------------------------------------------------------
//                hostReadSpy.mjs - Loaded before the home guard: each host path a file system call still reaches once the guard has answered it (item 12)
// ------------------------------------------------------------------------------------------------

// Plain JavaScript, imported first (`--import`), so it wraps the file system beneath the guard and sees the path each call
// finally reaches. It counts from the moment the guard is in place (its own `PATH` lookups come before): every path
// outside what a replay may reach is a host read, the real home's included.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = process.env.AGEN_AI_HOST_READ_SPY;
const [realpath, readdir, lstat] = [fs.realpathSync.native, fs.readdirSync, fs.lstatSync];
/** A root as named and as the file system resolves it (macOS's `/tmp` is `/private/tmp`). */
const resolved = (root) => { try { return [root, realpath(root)]; } catch { return [root]; } };
/** Where each of a `node_modules` directory's packages resolves, scoped ones included: a copy's links lead out of it. */
const dependencies = (directory) => {
  const entries = (path) => { try { return readdir(path).map((name) => join(path, name)); } catch { return []; } };
  return entries(directory).flatMap((path) => (basename(path).startsWith('@') ? entries(path) : [path])).flatMap(resolved);
};
const folded = (path) => path.toLowerCase();
const inside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
/** Calls that read a path's metadata, never what it holds: on a directory an allowed root lies under, as resolving a path walks it. */
const METADATA = new Set(['access', 'exists', 'lstat', 'stat', 'realpath'].flatMap((name) => [name, `${name}Sync`]));
const reached = new Set();
let allowed;
/**
 * The Node install's own paths: the executable, and what its prefix keeps for Node alone (its modules, headers and
 * docs), never the prefix itself, which for a system Node is all of `/usr`.
 */
const nodeInstall = () => [...new Set([process.execPath, realpath(process.execPath)])].flatMap((executable) => {
  const prefix = dirname(dirname(executable));
  return [executable, join(prefix, 'lib', 'node_modules'), join(prefix, 'include', 'node'), join(prefix, 'share', 'doc', 'node')];
});

/**
 * What a replay may reach, known once the guard is in place: the checkout (`AGEN_AI_HOST_READ_SPY_ROOT`) and what its and
 * the working package's dependencies resolve to, the temporary directory (where the guard answers host paths from), the
 * throwaway home, the Node install's own paths and `/dev`.
 */
const allowedRoots = () => {
  const root = process.env.AGEN_AI_HOST_READ_SPY_ROOT;
  const modules = root ? join(root, 'node_modules') : undefined;
  return (allowed ??= [root, tmpdir(), process.env.HOME, '/dev'].filter(Boolean).flatMap(resolved).concat(nodeInstall(),
    modules ? [...resolved(modules), ...dependencies(modules)] : [], dependencies(join(process.cwd(), 'node_modules'))));
};

function note(value, call) {
  if (!globalThis[Symbol.for('agen-ai.opencode.isolated-home')]) return;
  const path = typeof value === 'string' ? value : value instanceof URL && value.protocol === 'file:' ? fileURLToPath(value)
    : Buffer.isBuffer(value) ? value.toString('utf8') : undefined;
  if (path === undefined || path.length === 0) return;
  const at = resolve(path);
  const roots = allowedRoots();
  const metadata = METADATA.has(call);
  if (roots.some((root) => inside(at, root) || (metadata && inside(root, at)))) return;
  // get-tsconfig probes case sensitivity with metadata on an alternate spelling of a loader path.
  const alternate = folded(at);
  if (roots.some((root) => inside(alternate, folded(root)) || (metadata && inside(folded(root), alternate)))) {
    if (process.platform !== 'linux') {
      try {
        const actual = realpath(at);
        if (roots.some((root) => inside(actual, root))) return;
      } catch { /* The probe can name a spelling that does not exist. */ }
    }
    if (metadata) {
      try { if (lstat(at, { throwIfNoEntry: false }) === undefined) return; } catch { /* An unverified path is recorded. */ }
    }
  }
  reached.add(at);
}

function spy(target, names, positions) {
  for (const name of names) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = Object.assign(function spied(...args) {
      for (const at of positions) note(args[at], name);
      return original.apply(this, args);
    }, original);
  }
}

const ONE_PATH = ['access', 'appendFile', 'chmod', 'chown', 'createReadStream', 'createWriteStream', 'exists', 'lstat', 'mkdir', 'mkdtemp',
  'open', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'statfs', 'truncate', 'unlink', 'utimes', 'watch',
  'watchFile', 'writeFile'];
const TWO_PATHS = ['copyFile', 'cp', 'link', 'rename', 'symlink'];
const forms = (names) => names.flatMap((name) => [name, `${name}Sync`]);
spy(fs, forms(ONE_PATH), [0]);
spy(fs, forms(TWO_PATHS), [0, 1]);
spy(fs.promises, ONE_PATH, [0]);
spy(fs.promises, TWO_PATHS, [0, 1]);
syncBuiltinESMExports();

process.on('exit', () => {
  if (out) fs.writeFileSync(out, JSON.stringify([...reached].sort()));
});
