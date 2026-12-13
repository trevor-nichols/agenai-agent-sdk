// ------------------------------------------------------------------------------------------------
//                homeGuard.ts - No test reaches the real home (checklist 12), loaded before every test file
// ------------------------------------------------------------------------------------------------
// The suite runs with a throwaway HOME, CLAUDE_CONFIG_DIR and XDG_* directories, and a TMPDIR outside
// the home, which every subprocess inherits; every other inherited value naming the real home is
// cleared at load (a list, PATH included, loses only those entries), and this process's CommonJS global
// folders are derived again from the result. Paths are compared as resolved real paths, so a symlink
// into the home is the home. A file operation that reaches the real home fails the
// test file at exit, even where the code under test swallows the error it also throws, and so does a
// subprocess whose environment lacks the throwaway HOME or CLAUDE_CONFIG_DIR, or holds a value of any
// name that names the real home: an absolute path, this account's `~` form or a `file:` URL, alone or as
// an entry of a `:` list. PATH is judged by its lookups: a bare command by every candidate the OS's
// lookup tries until it finds one, a script by its `#!` interpreter in turn (env(1)'s command by env's
// own lookup), and a shell or env(1) by every entry, since what it runs is not read: arguments never
// are. Exemptions are exact: the repository root (found by its workspace marker; without one,
// nothing is exempt), another checkout of the same repository that its node_modules resolves into, and
// the Node executable the tests run. Above a root only module resolution's own lookups are allowed:
// metadata, and package.json reads, inside each ancestor's node_modules (as a resolver walking up does).
// A path is in the home when it lies under the account's home as written, as well as when its target
// does, so a credential directory there linked to another volume is still the home. The guard's own
// tests name a throwaway stand-in home (AGEN_AI_GUARD_ACCOUNT_HOME), guarded as the real one, which
// stays guarded beside it. Once the guard trips, nothing outside the repository, the run's temporary
// root and Node itself is open to the process, a resolver's lookups above the repository included. The account's home that `os.userInfo()` gives (what code falls back to without HOME) is a
// throwaway one too: every look into it is counted (`Symbol.for('agen-ai.accountHome')`) and fails the
// test process, as nothing the suite runs has a reason to fall back.
// The API-key live smokes load it too; the owner's-login runs (test:live:owner, test:live:login) are the
// one intended exception. It is loaded before anything else (tsx included), so nothing has used the
// original TMPDIR first.

import childProcess from 'node:child_process';
import fs from 'node:fs';
import Module, { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// The guard's own lookups, captured before any operation is wrapped.
const realpath = fs.realpathSync.native;
const lstat = fs.lstatSync;
const readlink = fs.readlinkSync;
const exists = fs.existsSync;
const readText = fs.readFileSync;
const stat = fs.statSync;
const access = fs.accessSync;
const open = fs.openSync;
const readInto = fs.readSync;
const close = fs.closeSync;
const [list, removeDirectory, unlink] = [fs.readdirSync, fs.rmdirSync, fs.unlinkSync];

/**
 * macOS mounts `/home` through its automounter, whose every lookup is slow, and nothing a test does can create a path there (that
 * takes root), so a path under it is resolved once.
 */
const automounted = new Map<string, string>();

/** The real path of `path` through its longest existing prefix: a symlink anywhere along it is followed, a dangling one too. */
function real(path: string, links = 0): string {
  if (process.platform === 'darwin' && links === 0 && resolve(path).startsWith('/home/')) {
    const found = automounted.get(path) ?? resolved(path, links);
    automounted.set(path, found);
    return found;
  }
  return resolved(path, links);
}

function resolved(path: string, links: number): string {
  const tail: string[] = [];
  for (let head = resolve(path); ; head = dirname(head)) {
    try {
      return join(realpath(head), ...[...tail].reverse());
    } catch {
      // Below: not resolvable as a whole, as when a link's target does not exist.
    }
    try {
      if (links < 32 && lstat(head).isSymbolicLink()) return real(join(resolve(dirname(head), readlink(head)), ...[...tail].reverse()), links + 1);
    } catch {
      // Below: nothing at this path.
    }
    if (dirname(head) === head) return resolve(path);
    tail.push(basename(head));
  }
}

/**
 * Removes a tree the guard made with the functions it captured, never `fs.rmSync` (Node 22's is JavaScript that calls whatever a
 * test has installed on `fs`): a symbolic link is removed as itself, never followed, and what another process removed first is gone.
 */
function removeOwned(path: string): void {
  try {
    if (!lstat(path).isDirectory()) return unlink(path);
    for (const name of list(path)) removeOwned(join(path, name));
    removeDirectory(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

const within = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
// The account's home, and the stand-in home the guard's own tests point into (AGEN_AI_GUARD_ACCOUNT_HOME): both are guarded.
const accountHome = os.userInfo().homedir;
const homes = [accountHome, ...(process.env.AGEN_AI_GUARD_ACCOUNT_HOME ? [process.env.AGEN_AI_GUARD_ACCOUNT_HOME] : [])]
  .map((path) => ({ written: resolve(path), resolved: real(path) }));
const realHome = homes[0]!.resolved;
/** Whether `path` (`found`, as resolved) lies in a home, as written or as resolved. */
const homeHolds = (path: string, found = real(path)) => homes.some((home) => within(found, home.resolved) || within(resolve(path), home.written));

const MARKER = 'pnpm-workspace.yaml';
/** What makes two checkouts the same repository: the workspace marker's content and the root package's name. */
const identity = (root: string) => {
  try {
    const manifest = JSON.parse(readText(join(root, 'package.json'), 'utf8')) as { name?: unknown };
    return JSON.stringify([readText(join(root, MARKER), 'utf8'), manifest.name ?? null]);
  } catch {
    return undefined;
  }
};
/** The nearest directory at or above `start` with the workspace marker and a root package, as a real path. */
function checkoutOf(start: string): string | undefined {
  for (let directory = start; ; directory = dirname(directory)) {
    if (exists(join(directory, MARKER)) && identity(directory) !== undefined) return real(directory);
    if (dirname(directory) === directory) return undefined;
  }
}
const repository = checkoutOf(dirname(fileURLToPath(import.meta.url)));
/** Another checkout of the same repository that this one's node_modules resolve into (an archive copy linked to a worktree). */
const linked = repository === undefined ? [] : [join(repository, 'node_modules'), join(dirname(fileURLToPath(import.meta.url)), '../../node_modules')]
  .filter((modules) => exists(modules))
  .map((modules) => checkoutOf(dirname(real(modules))))
  .filter((root): root is string => root !== undefined && root !== repository && identity(root) === identity(repository));
const roots = repository === undefined ? [] : [repository, ...new Set(linked)];
const executables = [real(process.execPath)];
const exempt = (path: string) => roots.some((root) => within(path, root)) || executables.includes(path);
/** Resolving an exempt path looks at each directory above it, and only at its metadata. */
const aboveExempt = (path: string) => [...roots, ...executables].some((root) => within(root, path));
const ancestorModules = [...new Set(roots.flatMap((root) => {
  const found: string[] = [];
  for (let directory = dirname(root); ; directory = dirname(directory)) {
    found.push(join(directory, 'node_modules'));
    if (dirname(directory) === directory) return found;
  }
}))];
/** A module resolver's lookup in an ancestor's node_modules: metadata, or a package.json read. */
const resolverLookup = (operation: string, path: string) => ancestorModules.some((modules) => within(path, modules))
  && (METADATA.has(operation) || operation === 'readFile' && basename(path) === 'package.json');

// TMPDIR is moved out of the home before anything is created in it.
if (homeHolds(os.tmpdir())) process.env.TMPDIR = real('/tmp');
// Every temporary path of a run lives under one root, named by the process that made it and inherited by every test process it starts,
// so a run stopped before its own cleanup leaves one root, which the next run removes once that process has gone.
const RUN_ROOT = /^agen-ai-claude-run-(\d+)-/u;
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
let runRoot: string | undefined;
if (!RUN_ROOT.test(basename(real(os.tmpdir())))) {
  const base = real(os.tmpdir());
  for (const entry of fs.readdirSync(base)) {
    const owner = Number(RUN_ROOT.exec(entry)?.[1]);
    if (owner > 0 && !alive(owner)) removeOwned(join(base, entry));
  }
  runRoot = fs.mkdtempSync(join(base, `agen-ai-claude-run-${process.pid}-`));
  process.env.TMPDIR = runRoot;
}
const home = fs.mkdtempSync(join(os.tmpdir(), 'agen-ai-test-home-'));
if (homeHolds(home)) throw new Error('The test home could not be placed outside the real home (checklist 12).');
for (const key of Object.keys(process.env)) if (key.startsWith('XDG_')) delete process.env[key];
Object.assign(process.env, {
  HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'),
  XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
  XDG_CACHE_HOME: join(home, '.cache'),
});

const violations = new Set<string>();

function refuse(violation: string): never {
  violations.add(violation);
  throw new Error(`A test reached the real home (checklist 12): ${violation}`);
}

// The account's home as `os.userInfo()` reports it: a throwaway directory, every look into which is counted.
const fallbackHome = fs.mkdtempSync(join(os.tmpdir(), 'agen-ai-account-home-'));
const fallback = { path: real(fallbackHome), account: accountHome, reads: new Set<string>() };
(globalThis as Record<symbol, unknown>)[Symbol.for('agen-ai.accountHome')] = fallback;
const userInfo = os.userInfo;
os.userInfo = ((options?: { encoding: BufferEncoding }) => ({ ...userInfo(options), homedir: fallbackHome })) as typeof os.userInfo;

const pathOf = (value: unknown) => typeof value === 'string' ? value : value instanceof URL && value.protocol === 'file:' ? fileURLToPath(value)
  : Buffer.isBuffer(value) ? value.toString() : undefined;

/** Whether `path` (`found`, as resolved) is in a home, as written or as resolved, and not exempt. */
const inHome = (path: string, found: string) => homeHolds(path, found) && !exempt(found);

/** The real path `value` names when it is in the real home and not exempt. */
function reaching(value: unknown): string | undefined {
  const path = pathOf(value);
  if (path === undefined) return undefined;
  const found = real(path);
  return inHome(path, found) ? found : undefined;
}

const METADATA = new Set(['access', 'exists', 'lstat', 'readlink', 'realpath', 'stat']);

/** What a file operation may still reach once the guard has tripped: the repository, the run's temporary root and Node itself. */
const temporaryRoot = real(os.tmpdir());
const openAfterTrip = (path: string) => exempt(path) || within(path, temporaryRoot);

/** `afterTrip`: a file operation, closed outside `openAfterTrip` once the guard has tripped (a process start is judged by its own rules). */
function guardPath(operation: string, value: unknown, afterTrip = false): void {
  const path = pathOf(value);
  if (path === undefined) return;
  const found = real(path);
  if (within(found, fallback.path) || within(resolve(path), resolve(fallbackHome))) fallback.reads.add(`${operation} ${path}`);
  if (afterTrip && violations.size > 0 && !openAfterTrip(found)) refuse(`${operation} ${path} after the guard tripped`);
  if (!inHome(path, found)) return;
  const kind = operation.replace(/Sync$/u, '');
  if (METADATA.has(kind) && aboveExempt(found) || resolverLookup(kind, found)) return;
  refuse(`${operation} ${path}${found === resolve(path) ? '' : ` (${found})`}`);
}

/** The path one entry of an environment value names: an absolute path, this account's `~` form, or a `file:` URL. */
function located(entry: string): string | undefined {
  if (entry.startsWith('/')) return entry;
  const tilde = /^~([^/]*)(.*)$/su.exec(entry);
  if (tilde) return tilde[1] === '' || tilde[1] === os.userInfo().username ? realHome + tilde[2] : undefined;
  if (!entry.startsWith('file:')) return undefined;
  try {
    return fileURLToPath(entry);
  } catch {
    return undefined;
  }
}
/** A value's `:`-separated entries, a `file:` URL kept whole. */
const entriesOf = (value: string) => value.split(':').reduce<string[]>((entries, part) => {
  if (entries.at(-1) === 'file') entries[entries.length - 1] = `file:${part}`;
  else entries.push(part);
  return entries;
}, []);

// Inherited values naming the real home never reach a child. A PATH entry the `node` lookup finds this Node in becomes a
// directory holding only a link to it, so bare `node` still runs the exempt executable and nothing else there is reachable.
const nodeOnly = join(home, '.agen-ai-node');
function inheritable(key: string, entry: string): string | undefined {
  const found = reaching(located(entry));
  if (found === undefined) return entry;
  if (key !== 'PATH' || real(join(found, 'node')) !== executables[0]) return undefined;
  if (!exists(nodeOnly)) {
    fs.mkdirSync(nodeOnly);
    fs.symlinkSync(process.execPath, join(nodeOnly, 'node'));
  }
  return nodeOnly;
}
for (const [key, value] of Object.entries(process.env)) {
  const entries = entriesOf(value ?? '');
  const kept = entries.map((entry) => inheritable(key, entry));
  if (kept.every((entry, index) => entry === entries[index])) continue;
  const left = kept.filter((entry) => entry !== undefined);
  if (left.length === 0) delete process.env[key];
  else process.env[key] = left.join(':');
}
// Node fixed CommonJS's global folders (NODE_PATH, $HOME/.node_modules, $HOME/.node_libraries) at startup, from the real home.
(Module as unknown as { _initPaths: () => void })._initPaths();

/** `guarded` with every own property of `original` (`realpath.native`, a promisified form guarded too). */
function adopt(guarded: (...args: unknown[]) => unknown, original: (...args: unknown[]) => unknown, guard: (args: readonly unknown[]) => void) {
  for (const key of Reflect.ownKeys(original)) {
    if (key === 'length' || key === 'name' || key === 'prototype') continue;
    const descriptor = Object.getOwnPropertyDescriptor(original, key)!;
    const custom = descriptor.value as ((...args: unknown[]) => unknown) | undefined;
    if (key === promisify.custom && typeof custom === 'function') {
      descriptor.value = function (this: unknown, ...args: unknown[]) { guard(args); return Reflect.apply(custom, this, args); };
    }
    Object.defineProperty(guarded, key, descriptor);
  }
  return guarded;
}

const ONE_PATH = ['access', 'appendFile', 'chmod', 'chown', 'createReadStream', 'createWriteStream', 'exists', 'lchown', 'lstat', 'lutimes',
  'mkdir', 'mkdtemp', 'open', 'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'statfs', 'truncate', 'unlink',
  'utimes', 'watch', 'watchFile', 'writeFile'];
const TWO_PATHS = ['copyFile', 'cp', 'link', 'rename', 'symlink'];

function wrap(target: Record<string, unknown>, name: string, paths: number): void {
  const original = target[name];
  if (typeof original !== 'function') return;
  const guard = (args: readonly unknown[]) => { for (let index = 0; index < paths; index += 1) guardPath(name, args[index], true); };
  target[name] = adopt(function (this: unknown, ...args: unknown[]) {
    guard(args);
    return Reflect.apply(original as (...args: unknown[]) => unknown, this, args);
  }, original as (...args: unknown[]) => unknown, guard);
}

for (const [names, paths] of [[ONE_PATH, 1], [TWO_PATHS, 2]] as const) {
  for (const name of names) {
    wrap(fs as unknown as Record<string, unknown>, name, paths);
    wrap(fs as unknown as Record<string, unknown>, `${name}Sync`, paths);
    wrap(fs.promises as unknown as Record<string, unknown>, name, paths);
  }
}

/** Programs that start whatever their script or arguments name, along PATH: the shells, and env(1). */
const LAUNCHERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'env']);

/** A bare command's lookup along `path` as execvp does it: every candidate up to the first executable file is tried, and that file runs. */
function lookup(operation: string, command: string, path: string, cwd: string): string | undefined {
  for (const entry of path.split(':')) {
    const candidate = resolve(cwd, entry, command);
    const found = reaching(candidate);
    if (found !== undefined) refuse(`${operation} looks ${command} up in the real home through PATH (${found})`);
    try {
      if (stat(candidate).isFile()) {
        access(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Not there, or not executable: the lookup goes on.
    }
  }
  return undefined;
}

/** A script's `#!` line as the kernel splits it: its interpreter, then that interpreter's arguments. */
function interpreterOf(file: string): string[] | undefined {
  let descriptor: number | undefined;
  try {
    if (!stat(file).isFile()) return undefined;
    descriptor = open(file, 'r');
    const head = Buffer.alloc(256);
    const line = head.subarray(0, readInto(descriptor, head, 0, head.length, 0)).toString('utf8').split('\n')[0]!;
    return line.startsWith('#!') ? line.slice(2).trim().split(/\s+/u).filter(Boolean) : undefined;
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) close(descriptor);
  }
}

/**
 * Starting `command`: the file it names, or every candidate its lookup tries, then a script's interpreter the same way (env(1)'s
 * command by env's own lookup). The launcher's name when what runs may start anything along PATH.
 */
function launches(operation: string, command: string, path: string, cwd: string, depth = 0): string | undefined {
  let file: string | undefined = resolve(cwd, command);
  if (command.includes('/')) guardPath(`${operation} command`, file);
  else file = lookup(operation, command, path, cwd);
  const line = file === undefined || depth > 4 ? undefined : interpreterOf(file);
  if (line === undefined || line.length === 0) return LAUNCHERS.has(basename(command)) ? basename(command) : undefined;
  const interpreter = resolve(cwd, line[0]!);
  if (basename(interpreter) !== 'env') return launches(operation, interpreter, path, cwd, depth + 1);
  guardPath(`${operation} command`, interpreter);
  const named = line.slice(1).find((arg) => !arg.startsWith('-') && !arg.includes('='));
  return named === undefined ? 'env' : launches(operation, named, path, cwd, depth + 1);
}

/** A subprocess: the throwaway HOME and CLAUDE_CONFIG_DIR, no value naming the real home, and nothing it starts in, runs or looks up there. */
function guardProcess(operation: string, args: readonly unknown[]): void {
  const options = args.find((arg, index) => index > 0 && arg !== null && typeof arg === 'object' && !Array.isArray(arg)) as
    { env?: NodeJS.ProcessEnv; cwd?: unknown; shell?: unknown; execPath?: unknown } | undefined;
  const env = options?.env ?? process.env;
  if (!env.HOME) refuse(`${operation} without a throwaway HOME`);
  if (!env.CLAUDE_CONFIG_DIR) refuse(`${operation} without a throwaway CLAUDE_CONFIG_DIR`);
  for (const [key, value] of Object.entries(env)) {
    if (key === 'PATH' || typeof value !== 'string') continue;
    for (const entry of entriesOf(value)) {
      const found = reaching(located(entry));
      if (found !== undefined) refuse(`${operation} with ${key} in the real home (${found})`);
    }
  }
  guardPath(`${operation} cwd`, options?.cwd);
  const cwd = resolve(pathOf(options?.cwd) ?? '.');
  const shell = options?.shell;
  const shelled = operation === 'exec' || operation === 'execSync' || Boolean(shell);
  const program = shelled ? typeof shell === 'string' ? shell : '/bin/sh' : pathOf(args[0]);
  const command = operation === 'fork' ? pathOf(options?.execPath) ?? process.execPath : program;
  if (operation === 'fork') guardPath('fork module', typeof args[0] === 'string' ? resolve(cwd, args[0]) : args[0]);
  if (command === undefined) return;
  const path = env.PATH ?? '/usr/bin:/bin';
  const launcher = launches(operation, command, path, cwd) ?? (shelled ? basename(command) : undefined);
  if (launcher === undefined) return;
  for (const entry of path.split(':')) {
    const found = reaching(located(entry) ?? resolve(cwd, entry));
    if (found !== undefined) refuse(`${operation} runs ${launcher} with PATH in the real home (${found})`);
  }
}

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork'] as const) {
  const original = childProcess[name] as (...args: unknown[]) => unknown;
  const guard = (args: readonly unknown[]) => guardProcess(name, args);
  (childProcess as unknown as Record<string, unknown>)[name] = adopt(function (this: unknown, ...args: unknown[]) {
    guard(args);
    return Reflect.apply(original, this, args);
  }, original, guard);
}
syncBuiltinESMExports();

process.on('exit', () => {
  removeOwned(runRoot ?? home);
  removeOwned(fallbackHome);
  if (fallback.reads.size > 0) {
    process.stderr.write(`Tests looked into the account home code falls back to without HOME (checklist 12):\n${[...fallback.reads].map((entry) => `  ${entry}`).join('\n')}\n`);
    process.exitCode = 1;
  }
  if (violations.size === 0) return;
  process.stderr.write(`Tests reached the real home (checklist 12):\n${[...violations].map((entry) => `  ${entry}`).join('\n')}\n`);
  process.exitCode = 1;
});
