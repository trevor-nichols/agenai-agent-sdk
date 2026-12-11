// ------------------------------------------------------------------------------------------------
//                loopbackLaunch.ts - Tests start the installed OpenCode with loopback as its only network (item 12) - Dependencies: loopbackBridge
// ------------------------------------------------------------------------------------------------

// Test hermeticity, not product behaviour: the provider launches OpenCode as its vendor ships it, network and update
// check included. Only tests confine the copy they run, so that no test reaches beyond this machine.

import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { connect, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findCheckout } from './checkout.js';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const BRIDGE = fileURLToPath(new URL('./loopbackBridge.mjs', import.meta.url));

/**
 * macOS: outbound only to this machine (the sandbox's `localhost` is every address of its own, and it names no finer
 * host), Unix sockets only in the launch's own `directory`, so no host socket (Docker's, a proxy's) relays its traffic,
 * and neither of mDNSResponder's doors, so no name resolves.
 */
export function loopbackProfile(directory: string): string {
  return [
    '(version 1)',
    '(allow default)',
    '(deny network-outbound)',
    '(allow network-outbound (remote ip "localhost:*"))',
    `(allow network-outbound (remote unix-socket (subpath ${JSON.stringify(directory)})))`,
    '(deny mach-lookup (global-name "com.apple.mDNSResponder") (global-name "com.apple.mDNSResponder.dnsproxy"))',
  ].join('\n');
}

/** Linux: the system a child runs on, read-only; a merged-`/usr` link is made again as the link it is. */
const SYSTEM = Object.freeze(['/usr', '/etc', '/sys', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']);
/** The program directories inside the bound system trees, a child's `PATH` after its installs' own. */
const SYSTEM_PATH = Object.freeze(['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']);
const isSocket = (path: string) => { try { return lstatSync(path).isSocket(); } catch { return false; } };
/** A path as its links resolve (review 31 B): what a bind binds and a walk walks. One that does not exist is as given. */
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };
/** The checkout tests run in, never bound into a child's sandbox: a read-only bind leaves a socket in it within reach. */
const CHECKOUT = findCheckout(process.cwd());

export function listenFixtureSocket(server: Server, path: string): Promise<void> {
  // Linux's pathname must leave a byte for the terminator in sockaddr_un.sun_path.
  if (process.platform === 'linux' && !path.startsWith('\0') && Buffer.byteLength(path) >= 108) {
    throw new Error(`The fixture's Unix socket path is too long: ${path}`);
  }
  return new Promise((resolve, reject) => {
    server.once('error', reject).listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

/** Whether `path`, its links resolved, is in the checkout: a link elsewhere that leads into it is. */
const inCheckout = (path: string) => {
  const resolved = real(path);
  return CHECKOUT !== undefined && (resolved === CHECKOUT || resolved.startsWith(`${CHECKOUT}${sep}`));
};

/** Every socket in `path`'s tree, no link followed. A kernel's `/sys` holds none; the system's trees are walked once a process. */
const walked = new Map<string, readonly string[]>();
function socketsIn(path: string): readonly string[] {
  const cached = walked.get(path);
  if (cached) return cached;
  const found: string[] = [];
  const walk = (at: string) => {
    let entry;
    try { entry = lstatSync(at); } catch { return; }
    if (entry.isSocket()) found.push(at);
    if (!entry.isDirectory()) return;
    let names: string[] = [];
    try { names = readdirSync(at); } catch { /* unreadable: nothing of it is reachable either */ }
    for (const name of names) walk(join(at, name));
  };
  if (path !== '/sys') walk(path);
  if (SYSTEM.includes(path)) walked.set(path, found);
  return found;
}

/** A read-only bind: what is bound, and where the child finds it. */
export type LoopbackBind = readonly [source: string, destination: string];

/**
 * A binary's own install, never an ancestor computed from its path (Codex's review 35 B): its file, at its real path and
 * at the path it is run by, and, only where the nearest manifest above that file names it as a `bin`, that package's
 * directory.
 */
export function installBinds(binary: string): readonly LoopbackBind[] {
  const real = realpathSync(binary);
  const binds: LoopbackBind[] = [[real, real], ...binary === real ? [] : [[real, binary] as const]];
  for (let at = dirname(real); ; at = dirname(at)) {
    const manifest = join(at, 'package.json');
    if (existsSync(manifest)) {
      let bin: unknown;
      try { bin = (JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: unknown }).bin; } catch { bin = undefined; }
      const named = typeof bin === 'string' ? [bin] : bin !== null && typeof bin === 'object' ? Object.values(bin) : [];
      if (named.some((entry) => typeof entry === 'string' && resolve(at, entry) === real)) binds.push([at, at]);
      return binds;
    }
    if (dirname(at) === at) return binds;
  }
}

/**
 * Linux: what the child sees of this machine, an allowlist under an empty root, never the host's nor the checkout's: the
 * system directories read-only, the launch's own private workspace and `binds` read-only (the runtime's and the binary's
 * own installs, each checkout file it needs copied into that workspace and bound at its own path), a private `/proc`,
 * `/dev`, `/tmp` and `/var/tmp`, and writable only the launch's own `directory` and what the launch needs (`writable`:
 * its working directory, home and XDG directories, the paths its arguments name but never a socket, and what the caller
 * says it reads). A host socket anywhere else, `DOCKER_HOST`'s included, is not there at all, and none is in what it
 * binds (`refuseSockets`).
 */
export function sandboxArgs(directory: string, readOnly: readonly string[], writable: readonly LoopbackBind[], binds: readonly LoopbackBind[] = []): string[] {
  const args: string[] = [];
  // bwrap itself binds what exists (`--ro-bind-try`): a test process's home guard answers `/etc` from a throwaway root.
  for (const path of SYSTEM) {
    let link: string | undefined;
    try { link = lstatSync(path).isSymbolicLink() ? readlinkSync(path) : undefined; } catch { link = undefined; }
    args.push(...link === undefined ? ['--ro-bind-try', path, path] : ['--symlink', link, path]);
  }
  // A container's own mounts over files in `/etc` (Docker's `hosts`, `resolv.conf` and `hostname`).
  for (const file of ['/etc/hosts', '/etc/resolv.conf', '/etc/hostname']) args.push('--ro-bind-try', file, file);
  args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp');
  for (const path of present(readOnly)) args.push('--ro-bind', path, path);
  for (const [source, destination] of presentBinds([[directory, directory], ...writable])) args.push('--bind', source, destination);
  for (const [source, destination] of binds) args.push('--ro-bind', source, destination);
  return args;
}
const present = (paths: readonly string[]) => [...new Set(paths.filter((path) => path.startsWith('/') && existsSync(path) && !isSocket(path)))].sort();
const presentBinds = (binds: readonly LoopbackBind[]) => [...new Map(binds.filter(([source]) => present([source]).length > 0)
  .map((bind) => [bind.join('\0'), bind] as const)).values()];
/** A path the child is given, bound by its real tree at its real path and at the path given: its links resolved first. */
const resolved = (path: string): LoopbackBind[] => {
  const target = real(path);
  return target === path ? [[target, target]] : [[target, target], [target, path]];
};

/** Refuses a launch any of whose bound trees, the system's included, holds a socket: the launch made none of them. */
function refuseSockets(trees: readonly string[]): void {
  const found = [...new Set(trees)].flatMap(socketsIn);
  if (found.length > 0) throw new Error(`No loopback-only launch: ${found.slice(0, 3).join(', ')} would be in reach, a socket the launch did not create.`);
}

/** What a child needs to write: its working directory, home and XDG directories, its path arguments, and `access`. */
const writableFor = (args: readonly string[], options: SpawnOptions & { cwd: string }, access: readonly string[]) => {
  const env = options.env ?? process.env;
  return [options.cwd, ...['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'].flatMap((name) => env[name] ? [env[name]!] : []),
    ...args.filter((arg) => arg.startsWith('/')), ...access];
};

/**
 * The launch's own workspace: the bridge, and each checkout file an argument names (a support module it imports), copied
 * and bound read-only at their own paths. A socket an argument names is never bound, so it is not there; a checkout
 * directory, or anything else of the checkout it would bind, is refused.
 */
function privateWorkspace(args: readonly string[]) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'lbw-')));
  const bridge = join(workspace, 'bridge.mjs');
  copyFileSync(BRIDGE, bridge);
  const copies: LoopbackBind[] = [];
  for (const [index, arg] of args.entries()) {
    if (!arg.startsWith('/') || !inCheckout(arg)) continue;
    const entry = statSync(arg, { throwIfNoEntry: false });
    if (entry === undefined || entry.isSocket()) continue;
    if (!entry.isFile()) {
      rmSync(workspace, { recursive: true, force: true });
      throw new Error(`No loopback-only launch: ${arg} is in the checkout, and only a file of it is copied into the launch's own workspace.`);
    }
    const copy = join(workspace, `${index}-${basename(arg)}`);
    copyFileSync(arg, copy);
    copies.push([copy, arg], ...real(arg) === arg ? [] : [[copy, real(arg)] as const]);
  }
  return { workspace, bridge, copies };
}

/** Each launch's own directories, removed as its child exits or fails to start, and at the latest as this process exits. */
const owned = new Set<string>();
process.once('exit', () => { for (const directory of owned) rmSync(directory, { recursive: true, force: true }); });
const ownedUntil = (child: ChildProcess, directories: readonly string[]) => {
  for (const directory of directories) owned.add(directory);
  const remove = () => { for (const directory of directories) { rmSync(directory, { recursive: true, force: true }); owned.delete(directory); } };
  child.once('exit', remove).once('error', remove);
};

/** Whether bwrap can make that sandbox here: not inside an unprivileged namespace that cannot nest one. */
let sandboxable: boolean | undefined;
const canSandbox = () => sandboxable ??= spawnSync('bwrap', ['--ro-bind', '/', '/', '--unshare-net', '--tmpfs', '/tmp', '--', 'true'],
  { stdio: 'ignore' }).status === 0;

export interface LoopbackLaunch {
  readonly child: ChildProcess;
  /** The origin from which this process reaches a server the child listens on at `origin`, on its own loopback. */
  reach(origin: string): Promise<string>;
  /** How the child is confined. */
  readonly confinement: 'sandbox-exec' | 'bwrap --unshare-net';
  /** The launch's own temporary directory, the child's `TMPDIR`: the one place its Unix sockets may be; removed as it exits. */
  readonly directory: string;
}

/**
 * Starts `command` with loopback as its only network: under `sandbox-exec` on macOS; on Linux in a network namespace of
 * its own (`bwrap --unshare-net`, so no abstract socket of the host's namespace is in reach either) over the sandbox above,
 * reached through a bridge, in the launch's own directory unless `options.cwd` names another. Refuses elsewhere, and on
 * Linux where bwrap cannot make that sandbox or a tree it would bind holds a socket, rather than start it unconfined.
 * `access`: what else the child reads or writes, such as a test's own scene.
 */
export function launchLoopbackOnly(command: string, args: readonly string[], options: SpawnOptions = {}, access: readonly string[] = []): LoopbackLaunch {
  if (process.platform !== 'darwin' && process.platform !== 'linux') {
    throw new Error(`No loopback-only launch on ${process.platform}: the installed OpenCode is not started unconfined.`);
  }
  if (process.platform === 'linux' && !canSandbox()) {
    throw new Error('No loopback-only launch: bwrap cannot make a sandbox here, so the host\'s sockets cannot be kept out of reach.');
  }
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'lb-')));
  const spawned = { ...options, env: { ...(options.env ?? process.env), TMPDIR: directory } };
  if (process.platform === 'darwin') {
    const child = spawn(SANDBOX_EXEC, ['-p', loopbackProfile(directory), command, ...args], spawned);
    ownedUntil(child, [directory]);
    return { child, reach: async (origin: string) => origin, confinement: 'sandbox-exec', directory };
  }
  try {
    return { ...bridged(directory, command, args, spawned, access), directory };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

/** The child in its own network namespace, its loopback reached through a Unix socket the bridge inside it serves. */
function bridged(directory: string, command: string, args: readonly string[], options: SpawnOptions, access: readonly string[]): Omit<LoopbackLaunch, 'directory'> {
  const socket = join(directory, 's');
  if (Buffer.byteLength(socket) > 100) throw new Error(`The bridge's socket path is too long for a Unix socket: ${socket}`);
  const cwd = typeof options.cwd === 'string' ? options.cwd : directory;
  const outside = args.filter((arg) => !inCheckout(arg));
  const installs = [...installBinds(process.execPath), ...command.startsWith('/') ? installBinds(command) : []];
  // Every path the child writes, its links resolved before it is judged, walked or bound.
  const writable = writableFor(outside, { ...options, cwd }, access).filter((path) => path.startsWith('/')).flatMap(resolved);
  const reached = [...installs, ...writable].map(([source]) => source).find(inCheckout);
  if (reached) throw new Error(`No loopback-only launch: ${reached} is in the checkout, which no launch binds.`);
  const { workspace, bridge, copies } = privateWorkspace(args);
  const binds = [...installs, ...copies];
  try {
    // Every bound path: the system's, the launch's own, what it writes, and each install and copy.
    refuseSockets([...SYSTEM.filter(existsSync), directory, workspace, ...present(writable.map(([source]) => source)), ...binds.map(([source]) => source)]);
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }
  // The child finds programs only where the launch bound them: each install's own directory, then the system's.
  const path = [...new Set([...installs.map(([, destination]) => dirname(destination)), ...SYSTEM_PATH])].join(':');
  const child = spawn('bwrap', ['--unshare-net', ...sandboxArgs(directory, [workspace], writable, binds), '--chdir', cwd,
    '--die-with-parent', '--', process.execPath, bridge, socket, command, ...args], { ...options, env: { ...(options.env ?? process.env), PATH: path } });
  ownedUntil(child, [directory, workspace]);
  const servers: Server[] = [];
  child.once('exit', () => { for (const server of servers) server.close(); });
  return {
    child,
    confinement: 'bwrap --unshare-net',
    async reach(origin) {
      const inner = new URL(origin);
      const header = Buffer.alloc(2);
      header.writeUInt16BE(Number(inner.port));
      const server = createServer((outer) => {
        const tunnel = connect(socket);
        outer.once('error', () => tunnel.destroy());
        outer.once('close', () => tunnel.destroy());
        tunnel.once('error', () => outer.destroy());
        tunnel.once('close', () => { if (!tunnel.readableEnded) outer.destroy(); });
        tunnel.once('connect', () => {
          tunnel.write(header);
          outer.pipe(tunnel).pipe(outer);
        });
      });
      servers.push(server);
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      return `${inner.protocol}//127.0.0.1:${port}`;
    },
  };
}
