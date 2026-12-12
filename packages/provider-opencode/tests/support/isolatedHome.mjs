// ------------------------------------------------------------------------------------------------
//                isolatedHome.mjs - Every test process runs in a throwaway home, reaching the real one fails it, and host paths are the fixture's (item 12)
// ------------------------------------------------------------------------------------------------

// Plain JavaScript, loaded first (`--import`), before tsx: nothing reads TMPDIR or the home before this guard moves them.

import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import './loopbackNetwork.mjs';
import './sendCensus.mjs';

// The real home is noted before it is replaced. The account's home holds even where a guarded process started this one
// with a throwaway `HOME` already.
const realpath = fs.realpathSync.native;
const exists = fs.existsSync;
const lstat = fs.lstatSync;
const stat = fs.statSync;
const access = fs.accessSync;
const readlink = fs.readlinkSync;
/** A symlink's target, or none: what is not a link, and what cannot be read (`ENOTDIR`, `EACCES`), is none. */
function target(at) {
  try {
    return lstat(at, { throwIfNoEntry: false })?.isSymbolicLink() ? readlink(at) : undefined;
  } catch {
    return undefined;
  }
}
/**
 * A path as the file system resolves it: the nearest existing ancestor's real path, then what does not exist yet; a
 * symlink whose target does not exist is followed to that target, where a write through it would land.
 */
function actual(path, links = 0) {
  let at = resolve(path);
  const rest = [];
  for (;;) {
    try {
      return join(realpath(at), ...rest);
    } catch {
      const dangling = links < 40 ? target(at) : undefined;
      if (dangling !== undefined) return actual(join(resolve(dirname(at), dangling), ...rest), links + 1);
      if (dirname(at) === at) return resolve(path);
      rest.unshift(basename(at));
      at = dirname(at);
    }
  }
}
const homes = [...new Set([homedir(), userInfo().homedir].map(actual))];
const inside = (path, root) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
const underHome = (path) => homes.some((root) => inside(path, root));
const packageName = (directory) => {
  try {
    return JSON.parse(fs.readFileSync(join(directory, 'package.json'), 'utf8')).name;
  } catch {
    return undefined;
  }
};
const pkg = actual(join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
const own = packageName(pkg);
/** The checkout of this repository `path` lies in: the workspace (its own `pnpm-workspace.yaml`) above a directory holding this package. */
function checkout(path) {
  let holds = false;
  for (let at = actual(path); ; at = dirname(at)) {
    holds ||= own !== undefined && packageName(at) === own;
    if (holds && exists(join(at, 'pnpm-workspace.yaml'))) return at;
    if (dirname(at) === at) return undefined;
  }
}
// The repository's root, which may itself live under the real home, and for an archive copy whose `node_modules` links into
// another checkout of the repository, that checkout's root. With neither found, nothing is exempt.
const modules = join(pkg, 'node_modules');
const listed = (directory) => {
  try {
    return fs.readdirSync(directory);
  } catch {
    return [];
  }
};
const links = listed(modules).flatMap((entry) => [join(modules, entry),
  ...(entry.startsWith('@') ? listed(join(modules, entry)).map((scoped) => join(modules, entry, scoped)) : [])]);
const repositories = [...new Set([pkg, modules, ...links].map(checkout).filter((root) => root !== undefined))];
/** Above a repository's root, only the `node_modules` directories module resolution looks in, in each of its ancestors. */
const ancestorModules = repositories.flatMap((root) => {
  const found = [];
  for (let at = dirname(root); ; at = dirname(at)) {
    found.push(join(at, 'node_modules'));
    if (dirname(at) === at) return found;
  }
});
/**
 * The executable files the tests run or read, exempt as those files only: Node, the installed OpenCode the binary tests
 * name, the Linux OpenCode the trace runs, the `opencode` candidate in each `PATH` directory, which the provider's lookup
 * of the installed OpenCode checks, and the installed Claude Code whose credential-store writers the drift check reads
 * as text, never running it.
 */
const candidates = (process.env.PATH ?? '').split(delimiter).filter((directory) => isAbsolute(directory)).map((directory) => join(directory, 'opencode'));
const executables = new Set([process.execPath, process.env.AGEN_AI_OPENCODE_BINARY, process.env.AGEN_AI_OPENCODE_TRACE_BINARY,
  process.env.AGEN_AI_CLAUDE_CODE_BINARY, ...candidates].filter(Boolean).map(actual));
/** A resolved path under the real home that no exemption covers: the repository roots, a linked checkout, the exact executables. */
const unexempt = (located, roots = repositories) => underHome(located) && !executables.has(located) && !roots.some((root) => inside(located, root));
/** The locations a value names: an absolute path, or each absolute entry of a path list. */
const locations = (value) => (typeof value === 'string' ? value.split(delimiter).filter((part) => isAbsolute(part)) : []);

// Every other variable naming a location under the real home is cleared before any child inherits it, whatever its name
// (`FPATH`, `ZDOTDIR`, a tool manager's directory), but `PATH`, whose lookups are checked by what they resolve to.
const MOVED = (variable) => variable === 'PATH' || variable === 'HOME' || variable === 'TMPDIR' || variable.startsWith('XDG_');
for (const [variable, value] of Object.entries(process.env)) {
  if (!MOVED(variable) && locations(value).some((part) => unexempt(actual(part)))) delete process.env[variable];
}

// TMPDIR is a private root, never the shared temporary directory (macOS's per-user one included), and outside the home,
// so the throwaway home and every temporary directory are too (item 12): this process's own, or the one a guarded
// parent made and handed down as its TMPDIR, which only its maker removes.
const inherited = process.env.AGEN_AI_OPENCODE_PRIVATE_TMPDIR;
const moved = inherited !== undefined && inherited === actual(tmpdir()) ? undefined
  : actual(fs.mkdtempSync(join(underHome(actual(tmpdir())) && sep === '/' ? '/tmp' : tmpdir(), 'agen-ai-opencode-tmp-')));
if (moved) process.env.TMPDIR = process.env.AGEN_AI_OPENCODE_PRIVATE_TMPDIR = moved;
const home = actual(fs.mkdtempSync(join(tmpdir(), 'agen-ai-opencode-home-')));
process.env.HOME = home;
const XDG = { XDG_CONFIG_HOME: '.config', XDG_DATA_HOME: '.local/share', XDG_STATE_HOME: '.local/state', XDG_CACHE_HOME: '.cache',
  XDG_RUNTIME_DIR: '.runtime' };
// Every other `XDG_*` naming a location (a `*_DIRS` list included) is replaced too, and one naming none is cleared.
for (const variable of Object.keys(process.env).filter((key) => key.startsWith('XDG_'))) {
  if (process.env[variable]?.includes(sep)) process.env[variable] = join(home, '.xdg', variable.toLowerCase());
  else delete process.env[variable];
}
for (const [variable, directory] of Object.entries(XDG)) process.env[variable] = join(home, directory);
// What hands a test the installed OpenCode (`openCodeGuard.ts`) checks this: only a process whose home this guard moved may start it.
globalThis[Symbol.for('agen-ai.opencode.isolated-home')] = true;

const reached = new Set();
function check(value) {
  const path = typeof value === 'string' ? value : value instanceof URL && value.protocol === 'file:' ? fileURLToPath(value)
    : Buffer.isBuffer(value) ? value.toString('utf8') : undefined;
  if (path === undefined || path.length === 0) return;
  const located = actual(path);
  if (unexempt(located, [...repositories, ...ancestorModules])) reached.add(located);
}

// The host paths a process reads outside its throwaway home (Claude Code's managed settings under `/Library` and `/etc`,
// the Kubernetes token under `/var/run`, a recording's file in another user's home under `/home`) are answered from a
// throwaway root, absent unless a test's fixture writes them there, so no replay depends on the machine it runs on or
// waits on it (macOS's automounter serves `/home`). Each such read is counted, by the path asked for.
const hostRoot = actual(fs.mkdtempSync(join(tmpdir(), 'agen-ai-opencode-host-')));
const HOST = /^\/(?:private\/)?(?:etc|var\/run)(?:\/|$)|^\/(?:Library|home)(?:\/|$)/u;
// OpenCode's discovery walks up from each directory it serves to `/` (review 32 B): a configuration file at the
// temporary directory, the throwaway roots' parent, or any directory above it, is the machine's, answered here too.
const ancestors = new Set([tmpdir(), actual(tmpdir())].flatMap((start) => {
  const found = [];
  for (let at = resolve(start); ; at = dirname(at)) {
    found.push(at);
    if (at === dirname(at)) return found;
  }
}));
const DISCOVERED = /^(.*?)\/(?:opencode\.jsonc?|\.opencode(?:\/.*)?)$/u;
const discoveredAbove = (asked) => {
  const holder = DISCOVERED.exec(asked)?.[1];
  return holder !== undefined && ancestors.has(holder || '/');
};
const hostReads = new Map();
globalThis[Symbol.for('agen-ai.opencode.host-paths')] = Object.freeze({ root: hostRoot, reads: hostReads });
/** Calls that read a path's metadata, never what it holds (`native` is `realpath`'s). */
const METADATA = new Set(['access', 'exists', 'lstat', 'stat', 'realpath', 'native'].flatMap((name) => [name, `${name}Sync`]));
/**
 * Whether the machine answers `call` on `asked` (a resolved path) rather than the throwaway root: anything but a host path or
 * a discovered configuration file, and of those what the account's homes, the exact executables, the repositories and the
 * `node_modules` above them hold, and the metadata of a directory a repository lies under (GitHub's checkout is under
 * `/home`), never what that directory holds.
 */
export function machineAnswers(asked, call, { homes: roots, executables: exact, repositories: checkouts, ancestorModules: modules, discovered }) {
  if (!(HOST.test(asked) || discovered(asked))) return true;
  if (roots.some((root) => inside(asked, root)) || exact.has(asked) || [...checkouts, ...modules].some((root) => inside(asked, root))) return true;
  return METADATA.has(call) && checkouts.some((root) => inside(root, asked));
}
const SCOPE = { homes, executables, repositories, ancestorModules, discovered: discoveredAbove };
function redirected(value, call) {
  const path = typeof value === 'string' ? value : value instanceof URL && value.protocol === 'file:' ? fileURLToPath(value)
    : Buffer.isBuffer(value) ? value.toString('utf8') : undefined;
  if (path === undefined || path.length === 0) return value;
  const asked = resolve(path);
  if (machineAnswers(asked, call, SCOPE)) return value;
  hostReads.set(asked, (hostReads.get(asked) ?? 0) + 1);
  return join(hostRoot, asked);
}

function watch(target, names, paths) {
  for (const name of names) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = Object.assign(function watched(...args) {
      for (const path of paths(args)) check(path);
      return original.apply(this, args);
    }, original);
  }
}
/** A file system call: each path argument answered from the host root where it names a host path, then checked. */
function watchFiles(target, names, positions) {
  for (const name of names) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = Object.assign(function watched(...args) {
      for (const at of positions) {
        args[at] = redirected(args[at], name);
        check(args[at]);
      }
      return original.apply(this, args);
    }, original);
  }
}

const ONE_PATH = ['access', 'appendFile', 'chmod', 'chown', 'createReadStream', 'createWriteStream', 'exists', 'lstat', 'mkdir', 'mkdtemp',
  'open', 'opendir', 'readFile', 'readdir', 'readlink', 'realpath', 'rm', 'rmdir', 'stat', 'statfs', 'truncate', 'unlink', 'utimes', 'watch',
  'watchFile', 'writeFile'];
const TWO_PATHS = ['copyFile', 'cp', 'link', 'rename', 'symlink'];
const forms = (names) => names.flatMap((name) => [name, `${name}Sync`]);
watchFiles(fs, forms(ONE_PATH), [0]);
watchFiles(fs, forms(TWO_PATHS), [0, 1]);
watchFiles(fs.promises, ONE_PATH, [0]);
watchFiles(fs.promises, TWO_PATHS, [0, 1]);
watchFiles(fs.realpathSync, ['native'], [0]);
watchFiles(fs.realpath, ['native'], [0]);
/**
 * A child's environment: every value naming a location under the real home outside the repository and the exact
 * executables, whatever its name, but `PATH`; and none without `HOME`, where the child resolves the real home.
 */
function environment(env, command) {
  if (!env || typeof env !== 'object') return;
  if (typeof env.HOME !== 'string' || env.HOME.length === 0) {
    reached.add(`a child process given an environment without HOME (${typeof command === 'string' ? basename(command) : 'a command'})`);
  }
  for (const [variable, value] of Object.entries(env)) {
    if (variable === 'PATH') continue;
    for (const part of locations(value)) if (unexempt(actual(part))) reached.add(`${actual(part)} (a child's ${variable})`);
  }
}
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
/** A shell command's program: its first word, unquoted. */
const program = (script) => /^\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))/u.exec(script)?.slice(1).find((word) => word !== undefined);
/** The executable a bare command name resolves to on `path`, as the child's own lookup finds it. */
function resolved(name, path, cwd) {
  for (const directory of (path ?? '').split(delimiter)) {
    const candidate = resolve(cwd, directory || '.', name);
    try {
      if (stat(candidate).isFile()) {
        access(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch { /* not there, or not executable: the lookup goes on */ }
  }
  return undefined;
}
/**
 * A child's command, by path or as its `PATH` lookup resolves it (a shell's script by its first word, shell or not), the
 * working directory it starts in, and the environment it starts with: the one it is given, or this process's as it
 * stands at the spawn, which a test may have changed since the guard set it.
 */
function launched(args, kind) {
  const options = args.filter((arg) => arg && typeof arg === 'object' && !Array.isArray(arg));
  const given = options.find((arg) => 'env' in arg && arg.env);
  const env = given ? given.env : process.env;
  environment(env, args[0]);
  const cwd = options.find((arg) => typeof arg.cwd === 'string')?.cwd ?? process.cwd();
  const list = args.find((arg) => Array.isArray(arg)) ?? [];
  const shelled = kind === 'shell' || options.some((arg) => arg.shell);
  const commands = [shelled ? program(String(args[0] ?? '')) : args[0],
    ...(SHELLS.has(basename(String(args[0] ?? ''))) && list[0] === '-c' ? [program(String(list[1] ?? ''))] : [])];
  for (const command of commands.filter((entry) => typeof entry === 'string' && entry.length > 0)) {
    const found = command.includes(sep) || kind === 'module' ? command : resolved(command, env.PATH, cwd);
    if (found !== undefined && unexempt(actual(resolve(cwd, found)))) reached.add(`${actual(resolve(cwd, found))} (run as ${basename(command)})`);
  }
  return options.map((arg) => arg.cwd);
}
watch(childProcess, ['spawn', 'spawnSync', 'execFile', 'execFileSync'], (args) => launched(args, 'file'));
watch(childProcess, ['exec', 'execSync'], (args) => launched(args, 'shell'));
watch(childProcess, ['fork'], (args) => launched(args, 'module'));
syncBuiltinESMExports();

process.on('exit', () => {
  // What the tests reached, taken before the guard removes its own roots: that walk (Node 22's, through the patched
  // functions) meets a test's dangling link into the real home without following it.
  const found = [...reached].sort();
  for (const made of [home, hostRoot, moved]) {
    try { if (made) fs.rmSync(made, { recursive: true, force: true }); } catch { /* a process still writing there */ }
  }
  if (found.length === 0) return;
  process.stderr.write(`Tests reached the real home (${homes.join(', ')}), which only the owner's-account live test may:\n${found.join('\n')}\n`);
  process.exitCode = 1;
});
