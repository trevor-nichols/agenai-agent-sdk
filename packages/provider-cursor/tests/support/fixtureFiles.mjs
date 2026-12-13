// @ts-check
import processes from 'node:child_process';
import fs from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hasAccountEnvironmentPath, isWithin, physicalPath } from './fixturePaths.mjs';

const { accessSync, existsSync, readFileSync, realpathSync, statSync } = fs;
// Environment-negative probes deliberately reach the child preloader.
export const spawnFixtureProbe = processes.spawnSync;
/** @param {string} start */
function repositoryRoot(start) {
  let directory = start;
  for (;;) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml')) && existsSync(join(directory, 'tsconfig.base.json'))) {
      for (const packageDirectory of ['packages/ai/provider-cursor', 'packages/provider-cursor']) {
        const manifest = join(directory, packageDirectory, 'package.json');
        if (existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).name === '@agen-ai/provider-cursor') return directory;
      }
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** @param {string} root */
function isGitCheckout(root) {
  try {
    let git = join(root, '.git');
    if (!statSync(git).isDirectory()) {
      const directive = /^gitdir: (.+)$/u.exec(readFileSync(git, 'utf8').trim());
      if (!directive) return false;
      git = resolve(root, directive[1]);
    }
    const common = join(git, 'commondir');
    const storage = existsSync(common) ? resolve(git, readFileSync(common, 'utf8').trim()) : git;
    return statSync(join(git, 'HEAD')).isFile() && statSync(join(storage, 'objects')).isDirectory();
  } catch { return false; }
}

/** @param {string} copy @param {string} checkout */
function matchesWorkspace(copy, checkout) {
  if (!isGitCheckout(checkout)) return false;
  try {
    return ['package.json', 'pnpm-workspace.yaml'].every((file) =>
      readFileSync(join(copy, file)).equals(readFileSync(join(checkout, file))));
  } catch { return false; }
}

/** @param {string} file @param {NodeJS.ProcessEnv} env @param {string} cwd */
function executablePath(file, env, cwd) {
  if (isAbsolute(file) || file.includes(sep)) return fromDirectory(cwd, file);
  for (const directory of (env.PATH ?? '/usr/bin:/bin').split(delimiter)) {
    const candidate = fromDirectory(cwd, directory) + sep + file;
    try {
      accessSync(candidate, fs.constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch { /* Continue the same executable search as spawn. */ }
  }
  return undefined;
}

/** @param {string} directory @param {string} file */
function fromDirectory(directory, file) {
  // Keep `..` until realpath so symlink traversal matches spawn's lookup.
  return isAbsolute(file) ? file : directory + sep + file;
}

/** @param {readonly string[]} roots */
function ancestorModuleDirectories(roots) {
  const modules = new Set();
  for (const root of roots) {
    for (let child = root, parent = dirname(child); parent !== child; child = parent, parent = dirname(child)) {
      modules.add(join(parent, 'node_modules'));
    }
  }
  return [...modules];
}

const readOnlyLookups = new Set(['exists', 'lstat', 'stat', 'readlink', 'realpath', 'openAsBlob']);
/** @param {unknown} flags */
function readOnlyFlags(flags) {
  return flags === undefined || flags === fs.constants.O_RDONLY || flags === 'r' || flags === 'rs' || flags === 'sr';
}

/** @param {string} method @param {unknown} options */
function isModuleLookup(method, options) {
  if (method === 'access') return typeof options !== 'number' || !(options & fs.constants.W_OK);
  if (method === 'open') return readOnlyFlags(typeof options === 'function' ? undefined : options);
  if (method === 'readFile' || method === 'createReadStream') {
    const field = method === 'readFile' ? 'flag' : 'flags';
    return readOnlyFlags(options && typeof options === 'object' ? Reflect.get(options, field) : undefined);
  }
  return readOnlyLookups.has(method);
}

const active = Symbol.for('agenai.cursor.test.homeGuard');
/** @param {string} accountHome */
export function guardFixtureFiles(accountHome) {
  if (Reflect.has(globalThis, active)) return () => {};
  Reflect.set(globalThis, active, true);
  /** @type {string[]} */
  const roots = [];
  const root = repositoryRoot(realpathSync(process.cwd()));
  if (root) {
    roots.push(root);
    const dependencies = join(root, 'node_modules');
    if (existsSync(dependencies)) {
      const resolved = realpathSync(dependencies);
      const checkout = repositoryRoot(dirname(resolved));
      if (checkout && checkout !== root && resolved === join(checkout, 'node_modules')
        && (!isWithin(accountHome, root) || isGitCheckout(root)) && matchesWorkspace(root, checkout)) {
        roots.push(checkout);
      }
    }
  }
  const git = executablePath('git', process.env, process.cwd());
  const executables = root ? new Set([realpathSync(process.execPath), git && physicalPath(git)]) : new Set();
  /** @param {string} path */
  const isExempt = (path) => roots.some((root) => isWithin(root, path)) || executables.has(path);
  const moduleDirectories = ancestorModuleDirectories(roots);
  let denied = false;
  const fail = () => { if (denied) process.exitCode = 1; };
  process.on('beforeExit', fail);

  /** @param {string} message @returns {never} */
  function refuse(message) {
    denied = true;
    throw new Error(message);
  }

  /** @param {unknown} value @param {boolean} [follow] @param {boolean} [moduleLookup] */
  function check(value, follow = true, moduleLookup = false) {
    const file = value instanceof URL ? fileURLToPath(value) : Buffer.isBuffer(value) ? value.toString() : value;
    if (typeof file !== 'string') return; // An already-open file descriptor.
    const resolved = follow ? physicalPath(file) : join(physicalPath(dirname(file)), basename(file));
    if (isWithin(accountHome, resolved) && !isExempt(resolved)) {
      // Node and Cursor probe package paths above the checkout. Both the
      // lookup and its destination must stay in an ancestor's module directory.
      if (moduleLookup && moduleDirectories.some((directory) =>
        isWithin(directory, resolve(file)) && isWithin(directory, resolved))) return;
      refuse('Cursor fixture cannot access the operating system account home.');
    }
  }

  /** @param {NodeJS.ProcessEnv} env */
  function checkChildEnvironment(env) {
    if (!env.HOME || !env.TMPDIR || !isAbsolute(env.HOME) || !isAbsolute(env.TMPDIR)) {
      refuse('Cursor fixture child requires an isolated HOME and TMPDIR.');
    }
    const home = physicalPath(env.HOME);
    const scratch = physicalPath(env.TMPDIR);
    if (isWithin(accountHome, home) || isWithin(accountHome, scratch) || isWithin(home, scratch)) {
      refuse('Cursor fixture child must keep HOME and TMPDIR outside the account home and each other.');
    }
    for (const [key, value] of Object.entries(env)) {
      if (key === 'PATH' || !value) continue;
      const configurationPath = key.startsWith('XDG_')
        || ['USERPROFILE', 'CURSOR_DATA_DIR', 'CURSOR_SANDBOX_POLICY_DIR'].includes(key);
      if ((configurationPath && !isAbsolute(value)) || hasAccountEnvironmentPath(accountHome, value, isExempt)) {
        refuse('Cursor fixture child has a configuration path in the account home.');
      }
    }
  }

  /** @param {string} file @param {NodeJS.ProcessEnv} env @param {string | URL} [cwd] */
  function checkExecutable(file, env, cwd) {
    const directory = cwd instanceof URL ? fileURLToPath(cwd) : cwd;
    const base = fromDirectory(process.cwd(), directory ?? '');
    for (const entry of (env.PATH ?? '/usr/bin:/bin').split(delimiter)) check(fromDirectory(base, entry));
    check(executablePath(file, env, base));
  }

  // These operations inspect or remove the directory entry itself. Follow
  // parent links but leave the last component to the filesystem operation.
  const entryOnly = new Set(['lstat', 'lchmod', 'lchown', 'lutimes', 'readlink', 'unlink', 'rm', 'rename', 'link', 'rmdir']);
  const twoPaths = new Set(['rename', 'link', 'copyFile', 'cp']);
  const methods = ['access', 'appendFile', 'chmod', 'chown', 'copyFile', 'cp', 'exists', 'lchmod', 'lchown', 'link',
    'lstat', 'lutimes', 'mkdir', 'mkdtemp', 'mkdtempDisposable', 'open', 'openAsBlob', 'opendir', 'readFile', 'readdir',
    'readlink', 'realpath', 'rename', 'rm', 'rmdir', 'stat', 'statfs', 'symlink', 'truncate', 'unlink', 'utimes',
    'watch', 'watchFile', 'unwatchFile', 'writeFile', 'glob'];
  /** @type {Array<() => void>} */
  const restore = [];
  /** @param {object} owner @param {string} key @param {string} method */
  function guard(owner, key, method) {
    const original = Reflect.get(owner, key);
    if (typeof original !== 'function') return;
    /** @this {unknown} @param {...unknown} args */
    function guarded(...args) {
      if (method === 'symlink') check(args[1], false);
      else if (method === 'glob') {
        check(/** @type {{cwd?: unknown}} */ (args[1])?.cwd ?? process.cwd());
        for (const pattern of Array.isArray(args[0]) ? args[0] : [args[0]]) check(pattern);
      } else {
        check(args[0], !entryOnly.has(method), isModuleLookup(method, args[1]));
        if (twoPaths.has(method)) check(args[1], !entryOnly.has(method));
      }
      return Reflect.apply(original, this, args);
    }
    Reflect.set(owner, key, guarded);
    restore.push(() => { Reflect.set(owner, key, original); });
    if (key === 'realpathSync' || key === 'realpath' && owner === fs) {
      Reflect.set(guarded, 'native', Reflect.get(original, 'native'));
      guard(guarded, 'native', method);
    }
  }
  for (const method of methods) {
    guard(fs, method, method);
    guard(fs, `${method}Sync`, method);
    guard(fs.promises, method, method);
  }
  for (const method of ['createReadStream', 'createWriteStream']) guard(fs, method, method);
  guard(process, 'chdir', 'chdir');
  const childPrototype = processes.ChildProcess.prototype;
  const spawn = Reflect.get(childPrototype, 'spawn');
  Reflect.set(childPrototype, 'spawn', /** @this {object} */ function (
    /** @type {{ file: string; cwd?: string | URL; envPairs?: string[] }} */ options,
  ) {
    const env = options.envPairs ? Object.fromEntries(options.envPairs.map((entry) => {
      const cut = entry.indexOf('=');
      return [entry.slice(0, cut), entry.slice(cut + 1)];
    })) : process.env;
    checkChildEnvironment(env);
    check(options.cwd);
    checkExecutable(options.file, env, options.cwd);
    return Reflect.apply(spawn, this, [options]);
  });
  restore.push(() => { Reflect.set(childPrototype, 'spawn', spawn); });
  for (const method of ['spawnSync', 'execFileSync', 'execSync']) {
    const call = Reflect.get(processes, method);
    Reflect.set(processes, method, /** @this {object} */ function (
      /** @type {string} */ file, /** @type {unknown[]} */ ...args
    ) {
      const options = /** @type {{ env?: NodeJS.ProcessEnv; cwd?: string | URL; shell?: boolean | string } | undefined} */
        (args.find((arg) => arg && typeof arg === 'object' && !Array.isArray(arg)));
      const env = options?.env ?? process.env;
      checkChildEnvironment(env);
      check(options?.cwd);
      const shell = Boolean(options?.shell) || method === 'execSync';
      const executable = typeof options?.shell === 'string' ? options.shell : shell ? '/bin/sh' : file;
      checkExecutable(executable, env, options?.cwd);
      return Reflect.apply(call, this, [file, ...args]);
    });
    restore.push(() => { Reflect.set(processes, method, call); });
  }
  syncBuiltinESMExports();
  const modules = registerHooks({
    load(url, context, next) {
      if (url.startsWith('file:')) check(new URL(url), true, true);
      return next(url, context);
    },
  });
  return () => {
    modules.deregister();
    for (const undo of restore.reverse()) undo();
    syncBuiltinESMExports();
    fail();
    process.removeListener('beforeExit', fail);
    Reflect.deleteProperty(globalThis, active);
  };
}
