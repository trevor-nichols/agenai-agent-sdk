// ------------------------------------------------------------------------------------------------
//                linuxLaunchView.ts - What an installed-Codex launch sees on Linux: an allowlist, never the host's root - Dependencies: none
// ------------------------------------------------------------------------------------------------

import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';

/** What one launch writes: its throwaway home, Codex's home in it, its working directory, and any path it writes. */
export interface LaunchPaths {
  readonly home: string;
  readonly codexHome?: string;
  readonly cwd?: string;
  readonly paths?: readonly string[];
  /** Directories of its own the launch's `PATH` puts first (stand-ins a test runs), writable like its other paths. */
  readonly pathBefore?: readonly string[];
}

/** The system's own directories, read-only; on a merged-`/usr` system the top-level ones are links into `/usr`, kept as links. */
const SYSTEM = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
/** The system's command directories, last on a launch's `PATH`, and the only ones bubblewrap is looked for in. */
export const SYSTEM_PATH = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
/** Where a launch finds the commands it runs from a bound install: links in its fresh `/tmp`, never a host `PATH` entry. */
export const LAUNCH_BIN = '/tmp/.codex-launch-bin';
const under = (path: string, roots: readonly string[]) => roots.some((root) => path === root || path.startsWith(`${root}/`));
const real = (path: string) => { try { return realpathSync(path); } catch { return undefined; } };
const outermost = (paths: readonly string[]) => [...new Set(paths)].filter((path, _, all) => !all.some((other) => other !== path && path.startsWith(`${other}/`)));
const executable = (path: string) => { try { accessSync(path, constants.X_OK); return true; } catch { return false; } };

/**
 * The real homes, which no bind may hold: `/`, each home and every directory above one are never bound. The home guard
 * records those the run began with, before it rewrote `HOME`; compared as paths, never read.
 */
const homes = () => {
  const guarded = (globalThis as Record<symbol, unknown>)[Symbol.for('agen-ai.provider-codex.realHomes')] as readonly string[] | undefined;
  return [...new Set([userInfo().homedir, ...guarded ?? []].map((path) => resolve(path)))];
};
const tooBroad = (directory: string, roots = homes()) => directory === '/' || roots.some((home) => home === directory || home.startsWith(`${directory}/`));

/**
 * The `PATH` entries a command is looked up in: never `/`, a home, a directory above one or one under a home (Ubuntu's
 * `~/.local/bin`), which are left untouched. None is bound: a launch sees only the installs found there.
 */
const searched = (path = process.env.PATH) => (path ?? '').split(delimiter).flatMap((entry) => {
  if (!entry || under(resolve(entry), homes())) return [];
  const found = real(entry);
  return found && !tooBroad(found) ? [found] : [];
});

/** The files a manifest's `bin` names inside its package: a string one, under the package's own name, a map several. */
function binsOf(directory: string): string[] {
  try {
    const { name, bin } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: unknown; bin?: unknown };
    if (typeof name !== 'string' || name === '') return [];
    const named = typeof bin === 'string' ? [bin] : bin !== null && typeof bin === 'object' ? Object.values(bin) : [];
    return named.flatMap((path) => typeof path === 'string' ? [real(resolve(directory, path)) ?? ''] : []).filter((path) => path.startsWith(`${directory}/`));
  } catch {
    return [];
  }
}

/** The file a Codex release's own manifest (`codex-package.json`, beside its `bin`, `codex-path` and resources) names as its entry point. */
function entrypointOf(directory: string): string | undefined {
  try {
    const { entrypoint } = JSON.parse(readFileSync(join(directory, 'codex-package.json'), 'utf8')) as { entrypoint?: unknown };
    const file = typeof entrypoint === 'string' ? real(resolve(directory, entrypoint)) : undefined;
    return file?.startsWith(`${directory}/`) ? file : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The install a binary runs from, never a computed ancestor: the npm package whose manifest's `bin` names it, or the
 * Codex release whose `codex-package.json` names it as its entry point (the search stopping short of `/`, a home and
 * everything above one), else the binary's own file. A project that merely holds the binary is no install of it.
 */
export function linuxInstallOf(file: string, roots = homes()): string {
  for (let directory = dirname(file); !tooBroad(directory, roots); directory = dirname(directory)) {
    if (existsSync(join(directory, 'package.json')) && binsOf(directory).includes(file)) return directory;
    if (existsSync(join(directory, 'codex-package.json')) && entrypointOf(directory) === file) return directory;
  }
  return file;
}

/** The file `command` runs, found on `path` when it names no directory. */
const fileOf = (command: string, path?: string) => {
  const file = command.includes('/') ? command : searched(path).map((directory) => join(directory, command)).find(executable);
  return file === undefined ? undefined : real(file);
};
/** The commands a launch runs by name, each with the file it runs, once: the command itself, Codex, and this Node. */
const named = (command: string, path?: string) => {
  const found = new Map<string, string>();
  for (const name of [command, 'codex', process.execPath]) {
    const file = fileOf(name, path);
    if (file !== undefined && !found.has(basename(name))) found.set(basename(name), file);
  }
  return [...found];
};

/** What a launch reads beyond the system: the installs of the command, of Codex and of this Node, and nothing of `PATH`. */
const readOnly = (command: string, path?: string) => outermost(named(command, path).map(([, file]) => linuxInstallOf(file)))
  .filter((bound) => !under(bound, SYSTEM));

/**
 * Whether no tree under `paths` holds a socket: each is walked without following links, and one it cannot read, or
 * past its bound of entries (the checkout's root `node_modules` holds about 220,000), counts as holding one. A
 * read-only bind does not stop `connect()`.
 */
export function linuxSocketFree(paths: readonly string[], bound = 1_000_000): boolean {
  let seen = 0;
  const free = (path: string): boolean => {
    if (++seen > bound) return false;
    const stat = lstatSync(path);
    if (stat.isSocket()) return false;
    if (!stat.isDirectory()) return true;
    return readdirSync(path).every((entry) => free(join(path, entry)));
  };
  try {
    return paths.every(free);
  } catch {
    return false;
  }
}

/**
 * Bubblewrap's arguments for one launch: the system directories read-only, a fresh `/dev`, `/proc` and `/tmp`, the
 * installs it runs from read-only, and its own paths writable, `TMPDIR` among them. Nothing else of the host is there,
 * and a launch refuses when a tree it would see read-only holds a socket it did not make. Its `PATH` is its own
 * directories, links to what it runs by name in the fresh `/tmp`, and the system's command directories, never the
 * `PATH` it inherits.
 */
export function linuxLaunchView(own: string, scope: LaunchPaths, command: string): string[] {
  const before = (scope.pathBefore ?? []).map((path) => real(path) ?? path);
  const owned = outermost([own, scope.home, scope.codexHome, scope.cwd, ...scope.paths ?? [], ...before].flatMap((path) => path === undefined ? [] : [real(path) ?? path]));
  const reads = readOnly(command).filter((path) => !under(path, owned));
  if (!linuxSocketFree(reads)) throw new Error('A tree an installed Codex launch would see holds a socket the launch did not make.');
  const system = SYSTEM.flatMap((path) => {
    try {
      return lstatSync(path).isSymbolicLink() ? ['--symlink', readlinkSync(path), path] : ['--ro-bind', path, path];
    } catch {
      return [];
    }
  });
  return [
    ...system, '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', LAUNCH_BIN,
    ...named(command).flatMap(([name, file]) => ['--symlink', file, join(LAUNCH_BIN, name)]),
    ...reads.flatMap((path) => ['--ro-bind', path, path]),
    ...owned.flatMap((path) => ['--bind', path, path]),
    '--setenv', 'PATH', [...before, LAUNCH_BIN, ...SYSTEM_PATH].join(delimiter),
    '--setenv', 'TMPDIR', own, '--chdir', real(scope.cwd ?? own) ?? own,
  ];
}
