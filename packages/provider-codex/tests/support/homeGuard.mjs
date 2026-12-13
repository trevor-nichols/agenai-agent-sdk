// ------------------------------------------------------------------------------------------------
//                homeGuard.mjs - Every test process runs in a throwaway home and fails if it touches the real one - Dependencies: none
// ------------------------------------------------------------------------------------------------

// Loaded with `--import` before tsx and any test module, in every test process, so it is plain JavaScript and
// tsx caches outside the real home. It points `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and the XDG base
// directories at a throwaway home, clears every other `XDG_*` variable and every variable but `PATH` whose
// value, or an entry of its path list, is in the real home, and moves `TMPDIR` out of it, so every subprocess
// and SDK call inherits them. It records each filesystem path, by its own name and by its real path, and each
// subprocess (its executable, directory and every environment value but `PATH`'s) that reaches the real home,
// and fails the process at exit when it saw one. Only the repository root, another checkout of the same repository that its `node_modules`
// resolves into, module resolution's lookups in their ancestors' `node_modules`, and the executables the
// tests run are exempt; without a repository root, nothing is.

import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import './networkGuard.mjs';

// ------------------------------------------------------------------------------------------------
//                Real Paths
// ------------------------------------------------------------------------------------------------

// Taken before any wrapping, so the guard's own lookups are neither recorded nor recursive.
const { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } = fs;
const realpathNative = fs.realpathSync.native;

/** The real path of `path`, or of its nearest existing ancestor followed by the rest. */
function realOf(path) {
  const rest = [];
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      return join(realpathNative(current), ...rest.reverse());
    } catch {
      if (dirname(current) === current) return resolve(path);
      rest.push(basename(current));
    }
  }
}

const within = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
const unique = (paths) => [...new Set(paths)];
const pathsIn = (value) => typeof value === 'string' ? value.split(delimiter).filter((entry) => isAbsolute(entry)) : [];

const realHomes = unique([userInfo().homedir, homedir()].filter(Boolean).flatMap((path) => [resolve(path), realOf(path)]));
const insideHome = (path) => realHomes.some((root) => within(path, root));
// The homes the run began with, which `HOME` no longer names once rewritten below: launch helpers skip paths under them.
globalThis[Symbol.for('agen-ai.provider-codex.realHomes')] = Object.freeze([...realHomes]);

// ------------------------------------------------------------------------------------------------
//                Exemptions
// ------------------------------------------------------------------------------------------------

const MARKER = 'pnpm-workspace.yaml';
const guardDirectory = dirname(fileURLToPath(import.meta.url));

function checkoutRoot(from) {
  for (let directory = from; ; directory = dirname(directory)) {
    if (existsSync(join(directory, MARKER))) return realOf(directory);
    if (dirname(directory) === directory) return undefined;
  }
}

/** Checkouts outside `root` that a `node_modules` between the guard and `root` resolves into, with `root`'s own workspace. */
function linkedCheckouts(root) {
  const workspace = readFileSync(join(root, MARKER), 'utf8');
  const linked = [];
  for (let directory = guardDirectory; within(realOf(directory), root); directory = dirname(directory)) {
    const modules = join(directory, 'node_modules');
    const real = existsSync(modules) ? realOf(modules) : undefined;
    const other = real === undefined || within(real, root) ? undefined : checkoutRoot(dirname(real));
    if (other !== undefined && readFileSync(join(other, MARKER), 'utf8') === workspace) linked.push(other);
    if (dirname(directory) === directory) break;
  }
  return linked;
}

function onPath(command, path) {
  for (const directory of pathsIn(path)) {
    const candidate = join(directory, command);
    try { if (statSync(candidate).isFile()) return candidate; } catch { /* not in this directory */ }
  }
  return undefined;
}

/** Module resolution walks up from a checkout as Node's resolver does: the `node_modules` of each ancestor, nothing else above it. */
function ancestorModules(root) {
  const modules = [];
  for (let directory = dirname(root); ; directory = dirname(directory)) {
    modules.push(join(directory, 'node_modules'));
    if (dirname(directory) === directory) return modules;
  }
}

const repository = checkoutRoot(guardDirectory);
const checkouts = repository === undefined ? [] : [repository, ...linkedCheckouts(repository)];
const exemptRoots = [...checkouts, ...checkouts.flatMap(ancestorModules)];
/**
 * Node itself and the installed Codex the opt-in comparisons and live runs start: finding Codex looks at `codex`
 * in each `PATH` directory, as execvp does, so those candidate files are exempt, never the directories.
 */
const executables = repository === undefined ? [] : unique([process.execPath, ...pathsIn(process.env.PATH).map((directory) => join(directory, 'codex'))]
  .flatMap((path) => [resolve(path), realOf(path)]));
const exempt = (path) => exemptRoots.some((root) => within(path, root)) || executables.includes(path);

// ------------------------------------------------------------------------------------------------
//                Throwaway Home
// ------------------------------------------------------------------------------------------------

const TEMPORARY_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'];
if (insideHome(realOf(tmpdir()))) {
  const outside = ['/tmp', '/var/tmp'].filter((candidate) => existsSync(candidate)).map(realOf).find((candidate) => !insideHome(candidate));
  if (outside === undefined) throw new Error('The test guard found no temporary directory outside the real home.');
  for (const name of TEMPORARY_VARIABLES) if (name === 'TMPDIR' || process.env[name] !== undefined) process.env[name] = outside;
}

const home = mkdtempSync(join(realOf(tmpdir()), 'codex-test-home-'));
const HOME_DIRECTORIES = {
  HOME: '', USERPROFILE: '', CODEX_HOME: '.codex', CLAUDE_CONFIG_DIR: '.claude',
  XDG_CONFIG_HOME: '.config', XDG_DATA_HOME: '.local/share', XDG_CACHE_HOME: '.cache', XDG_STATE_HOME: '.local/state',
};
/** A path in the real home, by its own name or its real path, that no exemption covers. */
const reachesHome = (path) => [resolve(path), realOf(path)].some((candidate) => insideHome(candidate) && !exempt(candidate));
for (const name of Object.keys(process.env)) {
  if (name === 'PATH' || Object.hasOwn(HOME_DIRECTORIES, name)) continue;
  if (name.startsWith('XDG_') || pathsIn(process.env[name]).some(reachesHome)) delete process.env[name];
}
for (const [name, directory] of Object.entries(HOME_DIRECTORIES)) {
  mkdirSync(join(home, directory), { recursive: true });
  process.env[name] = join(home, directory);
}
// What `requireHomeGuard.ts` checks, so a runner that leaves the guard out fails its tests.
globalThis[Symbol.for('agen-ai.provider-codex.homeGuard')] = home;

// ------------------------------------------------------------------------------------------------
//                Recording
// ------------------------------------------------------------------------------------------------

const touched = new Map();

function record(key) {
  if (!touched.has(key)) touched.set(key, new Error().stack?.split('\n').slice(3, 9).join('\n') ?? '');
}

function check(value, api) {
  let path;
  if (typeof value === 'string') path = value;
  else if (Buffer.isBuffer(value)) path = value.toString();
  else if (value instanceof URL && value.protocol === 'file:') path = fileURLToPath(value);
  if (path === undefined || path.length === 0) return;
  if (reachesHome(path)) record(`${api} ${realOf(path)}`);
}

const SKIPPED_KEYS = new Set(['length', 'name', 'prototype', 'arguments', 'caller']);

/**
 * `original` behind `inspect`, keeping what callers read off it; `native` and `promisify.custom` are guarded too.
 * A promisified function names itself as its own `promisify.custom`, so each original is wrapped once.
 */
function guarded(original, inspect, seen = new Map()) {
  const known = seen.get(original);
  if (known) return known;
  const wrapped = function (...args) {
    inspect(args);
    return original.apply(this, args);
  };
  seen.set(original, wrapped);
  for (const key of Reflect.ownKeys(original)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const value = original[key];
    wrapped[key] = typeof value === 'function' && (key === 'native' || key === promisify.custom) ? guarded(value, inspect, seen) : value;
  }
  return wrapped;
}

function wrap(owner, name, positions, label) {
  const original = owner[name];
  if (typeof original !== 'function') return;
  owner[name] = guarded(original, (args) => {
    for (const position of positions) check(args[position], `${label}.${name}`);
  });
}

const ONE_PATH = ['access', 'appendFile', 'chmod', 'chown', 'createReadStream', 'createWriteStream', 'exists', 'lstat', 'mkdir', 'mkdtemp',
  'open', 'opendir', 'readdir', 'readFile', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'statfs', 'truncate', 'unlink', 'utimes',
  'watch', 'watchFile', 'writeFile'];
const TWO_PATHS = ['copyFile', 'cp', 'link', 'rename', 'symlink'];
const promises = fs.promises;
for (const name of ONE_PATH) {
  wrap(fs, name, [0], 'fs');
  wrap(fs, `${name}Sync`, [0], 'fs');
  wrap(promises, name, [0], 'fs.promises');
}
for (const name of TWO_PATHS) {
  wrap(fs, name, [0, 1], 'fs');
  wrap(fs, `${name}Sync`, [0, 1], 'fs');
  wrap(promises, name, [0, 1], 'fs.promises');
}

// ------------------------------------------------------------------------------------------------
//                Subprocesses
// ------------------------------------------------------------------------------------------------

/** The file a subprocess runs: a path as given, else the first match on the `PATH` it gets. */
function executable(name, command, options) {
  if (typeof command !== 'string' || command.length === 0) return undefined;
  const file = name === 'exec' || name === 'execSync' ? command.trim().split(/\s+/u)[0] : command;
  const cwd = typeof options?.cwd === 'string' ? options.cwd : process.cwd();
  if (name === 'fork' || file.includes(sep)) return resolve(cwd, file);
  return onPath(file, (options?.env ?? process.env).PATH);
}

for (const name of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync', 'fork']) {
  const original = childProcess[name];
  if (typeof original !== 'function') continue;
  childProcess[name] = guarded(original, (args) => {
    const options = args.slice(1).find((arg) => typeof arg === 'object' && arg !== null && !Array.isArray(arg));
    const label = `child_process.${name}`;
    check(executable(name, args[0], options), label);
    check(options?.cwd, `${label} cwd`);
    // An explicit environment is the child's whole environment: without a home of its own, Codex finds the account's.
    for (const variable of ['HOME', 'CODEX_HOME']) if (options?.env && !options.env[variable]) record(`${label} env lacks ${variable}`);
    // `PATH` is checked through the executable it finds, never as a list of directories.
    for (const [variable, value] of Object.entries(options?.env ?? process.env)) {
      if (variable !== 'PATH') for (const path of pathsIn(value)) check(path, `${label} env.${variable}`);
    }
  });
}
syncBuiltinESMExports();

process.on('exit', () => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* the throwaway home is temporary */ }
  if (touched.size === 0) return;
  process.stderr.write(`The real home was touched ${touched.size} time(s); every test runs in a throwaway home.\n`);
  for (const [key, stack] of touched) process.stderr.write(`  ${key}\n${stack}\n`);
  process.exitCode = 1;
});

// Redirect scripted reads of system and library inputs before any provider test starts.
await import('./hostInputs.mjs');
