// ------------------------------------------------------------------------------------------------
//                confinement.ts - The installed Claude Code launched loopback-only (checklist 12)
// ------------------------------------------------------------------------------------------------
// The proxy variables (netGuard.ts) send what Claude Code would send beyond loopback to a closed loopback
// port, but a host unix socket (Docker's, a local proxy's) could still relay traffic. So every test launch
// of the installed Claude Code goes through `confined`: on macOS a sandbox that allows outbound traffic only
// to loopback addresses and to unix sockets in a directory only that launch uses (its TMPDIR, never the
// shared per-user one), with no keychain; on Linux a network namespace of its own, which holds only its own loopback
// (no host address, no host loopback listener, no abstract unix socket), and a mount namespace (bubblewrap, in a user namespace) built from an
// allowlist: the system's directories, the binary's own install and Node's file, a private /tmp and /var/tmp, and of the run's
// root (homeGuard.ts gives each run one) only the launch's own trees: its directory, home and working
// directory, and the run's files it names. A read-only bind still lets `connect()` reach a socket in it, so a
// launch whose bound trees hold a unix socket it did not create is refused; each launch looks in every tree it binds (systemSockets.ts).
// The system's directories are first walked as this module loads, outside every test: on a cold disk (a GitHub runner's /usr holds
// millions of entries) that walk takes minutes, and those after it are quick. A listener of the test's own is reached on Linux only
// through a unix socket bound into the launch's directory, relayed to the same loopback port inside its namespace. A Linux launch's
// processes end with it: they run in a PID namespace of its own that bubblewrap ends once it exits (`--die-with-parent`; bubblewrap
// forwards no signal, and in a user namespace that flag alone leaves the command running). So that a stop sent to the launch's process
// group reaches the command and leaves it its own shutdown, bubblewrap starts with SIGTERM, SIGINT and SIGHUP ignored (env(1) execs it)
// and the command with them at their defaults: the launch ends with its command, or when it is killed (one of those signals sent to the
// launch alone does nothing). On macOS the launch execs into its command, so what stops the launch stops the command. Where neither
// sandbox is available the launch is refused, never made unconfined. macOS cannot nest one sandbox in another, so a file that launches
// Claude Code runs outside any sandbox its runner applies.

import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { rememberedSocket, sharedSocket, socketUnder, WALK_MS } from './systemSockets.js';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
/** What a launcher script fills in when it runs (`confinedExecutable`): the directory it makes, and its home and working directory. */
const OWN = '$own';
const HOME = '$HOME';
const PWD = '$PWD';
const BWRAP = ['/usr/bin/bwrap', '/bin/bwrap'].find((path) => existsSync(path));
const SYSTEM = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
/** The stops a Linux launch's bubblewrap ignores and its command receives. */
const STOPS = 'TERM,INT,HUP';

/**
 * What a launch works in: its working directory and environment, whose home and the run's paths it names are bound for it on Linux,
 * (`workspace`) a tree of the run's made for this launch alone, bound whole, and (`reach`) the loopback ports of this process's own
 * listeners it reaches.
 */
export interface ClaudeCodeLaunchPlace {
  readonly cwd?: string; readonly env?: Readonly<Record<string, string | undefined>>; readonly workspace?: string; readonly reach?: readonly number[];
}

/**
 * Run by Node inside a Linux launch's network namespace before its command: each reached port listens on the namespace's loopback and
 * relays to the unix socket bound for it in the launch's directory. The command starts once every port listens, in the relay's process
 * group (the one the provider signals), with the launch's stdio, which the relay then holds none of; a signal the group gets reaches the
 * command itself, and the relay only waits for its exit, which is the relay's. Only this direction is relayed: a listener the command
 * opens inside the namespace is out of the test's reach (unsupported; no test connects to one).
 */
const RELAY = `const net = require('net'), fs = require('fs'), { spawn } = require('child_process'), { constants } = require('os');
const [own, ports, command, ...args] = process.argv.slice(1);
const cwd = process.cwd();
process.chdir(own);
const list = ports.split(',');
let listening = 0;
for (const port of list) net.createServer((inbound) => {
  const outbound = net.connect('reach-' + port);
  inbound.pipe(outbound).pipe(inbound);
  inbound.on('error', () => outbound.destroy());
  outbound.on('error', () => inbound.destroy());
}).listen(Number(port), '127.0.0.1', () => {
  if (++listening < list.length) return;
  const child = spawn(command, args, { cwd, stdio: 'inherit' });
  for (const [fd, flags] of [[0, 'r'], [1, 'w'], [2, 'w']]) { fs.closeSync(fd); fs.openSync('/dev/null', flags); }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => undefined);
  child.on('error', () => process.exit(127));
  child.on('exit', (code, signal) => process.exit(code ?? 128 + constants.signals[signal]));
});`;

/** The unix socket this process serves for its loopback `port`, one per port for the run, made in a directory of its own. */
const relays = new Map<number, string>();
function relay(port: number): string {
  const known = relays.get(port);
  if (known) return known;
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-claude-reach-')));
  const server = createServer((inbound) => {
    const outbound = connect(port, '127.0.0.1');
    inbound.pipe(outbound).pipe(inbound);
    inbound.on('error', () => outbound.destroy());
    outbound.on('error', () => inbound.destroy());
  });
  // A unix socket's path holds about a hundred bytes, so it is bound by its name in its directory (listen binds before it returns).
  const back = process.cwd();
  process.chdir(directory);
  try { server.listen({ path: `reach-${port}` }); } finally { process.chdir(back); }
  server.unref();
  relays.set(port, join(directory, `reach-${port}`));
  return join(directory, `reach-${port}`);
}

/** The macOS profile: outbound only to loopback addresses and to unix sockets under `root`, and no keychain (a test never signs in). */
export function claudeCodeSandboxProfile(root: string): string {
  return '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
    + `(allow network-outbound (remote unix-socket (subpath ${JSON.stringify(root)})))`
    + '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))';
}

/** The system's own directories, read-only (a merged-/usr link stays a link), with nothing of /run, /var, /home or the host's /tmp. */
function system(): Readonly<{ trees: string[]; binds: string[] }> {
  const present = SYSTEM.filter((path) => existsSync(path));
  const trees = present.filter((path) => !lstatSync(path).isSymbolicLink());
  return { trees, binds: present.flatMap((path) => (trees.includes(path) ? ['--ro-bind', path, path] : ['--symlink', readlinkSync(path), path])) };
}

/**
 * A binary's own install, never a computed ancestor (one would bind a whole home for a binary in `~/bin`): the package directory it sits at
 * the root of when that manifest is a Claude Agent SDK platform package's and names the binary (in `files` or `bin`), as the native binary
 * ships, else its file alone, at its real path and at the path it is named by.
 */
function install(binary: string): string[] {
  const real = realpathSync(binary);
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(real), 'package.json'), 'utf8')) as { name?: unknown; files?: unknown; bin?: unknown };
    const bins = typeof manifest.bin === 'string' ? [manifest.bin] : manifest.bin && typeof manifest.bin === 'object' ? Object.values(manifest.bin) : [];
    const names = Array.isArray(manifest.files) && manifest.files.includes(basename(real))
      || bins.some((entry) => typeof entry === 'string' && join(dirname(real), entry) === real);
    if (typeof manifest.name === 'string' && manifest.name.startsWith('@anthropic-ai/claude-agent-sdk-') && names) return [dirname(real)];
  } catch {
    // No manifest beside it: the file alone.
  }
  return [...new Set([real, binary])];
}

// The first walk of the system's trees, the long one on a cold disk, is made as this module loads, outside every test. Each launch walks
// them again with the installs it binds, so what it binds is what it has just looked in.
if (process.platform === 'linux' && BWRAP) {
  try {
    sharedSocket(system().trees, WALK_MS.loading);
  } catch (error) {
    throw new Error(`The system's trees could not be walked as the confinement loaded: ${(error as Error).message}`);
  }
}

function refuseSocket(found: string | undefined): void {
  if (found) throw new Error(`A tree bound for the launch holds a unix socket it did not create (${found}): the launch is refused.`);
}

/** The run's trees `place` names that exist: its home and working directory (writable), and an absolute path a variable or argument names. */
function named(root: string, place: ClaudeCodeLaunchPlace, args: readonly string[]): Readonly<{ writable: string[]; readable: string[] }> {
  const inRun = (path: string) => path === root || path.startsWith(`${root}/`);
  const real = (paths: readonly (string | undefined)[]) => [...new Set(paths.filter((path): path is string => !!path?.startsWith('/') && existsSync(path))
    .map((path) => realpathSync(path)).filter(inRun))];
  const writable = real([place.workspace, place.env?.HOME, place.cwd])
    .filter((path, _, all) => !all.some((tree) => tree !== path && path.startsWith(`${tree}/`)));
  const readable = real([...Object.values(place.env ?? {}).flatMap((value) => value?.split(':') ?? []), ...args.flatMap((arg) => arg.split('='))])
    .filter((path) => !writable.some((tree) => path === tree || path.startsWith(`${tree}/`)));
  return { writable, readable };
}

/** Whether this machine can confine a launch. */
export const claudeCodeConfinable = (): boolean => (process.platform === 'darwin' && existsSync(SANDBOX_EXEC))
  || (process.platform === 'linux' && BWRAP !== undefined);

/** A directory only one launch uses, never the shared per-user temporary directory: its TMPDIR, and the one place its sockets may be. */
export function claudeCodeLaunchDirectory(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-claude-launch-')));
}

/**
 * `command` with `args`, launched loopback-only (above) in `place`, its TMPDIR `own` (a directory only this launch uses); throws where no
 * sandbox can confine it, or where a tree it would reach holds a unix socket it did not create. The ports `place` names are reached as this
 * process's loopback (on Linux through the relay, which needs this process's event loop free while the launch runs).
 */
export function confined(command: string, args: readonly string[], own = claudeCodeLaunchDirectory(), place: ClaudeCodeLaunchPlace = {}): [string, string[]] {
  const script = own === OWN;
  const launch = script ? own : realpathSync(own);
  if (process.platform === 'darwin' && existsSync(SANDBOX_EXEC)) {
    if (!script) refuseSocket(socketUnder([launch]));
    return [SANDBOX_EXEC, ['-p', claudeCodeSandboxProfile(launch), '/usr/bin/env', `TMPDIR=${launch}`, command, ...args]];
  }
  if (process.platform === 'linux' && BWRAP) {
    const root = realpathSync(tmpdir());
    const { trees, binds } = system();
    const tools = [...new Set([...install(command), ...install(process.execPath)])];
    const shared = [...trees, ...tools];
    // A remembered socket refuses the launch, but the walk still runs: each socket it finds is remembered for the launches after.
    const known = rememberedSocket(shared);
    let walked: string | undefined;
    try {
      walked = sharedSocket(shared);
    } catch (error) {
      if (known === undefined) throw error;
    }
    refuseSocket(known ?? walked);
    // A launcher script binds its home and working directory and looks for sockets in them when it runs.
    const { writable, readable } = script ? { writable: [HOME, PWD], readable: [] } : named(root, place, args);
    if (!script) refuseSocket(socketUnder([launch, ...writable, ...readable]));
    // PATH holds only what the launch can run: the bound installs' directories and the system's own.
    const path = [...new Set([...tools.map((tool) => (statSync(tool).isDirectory() ? tool : dirname(tool))),
      ...['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].filter((directory) => existsSync(directory))])].join(':');
    const reach = place.reach ?? [];
    const relayed = reach.length > 0 ? [realpathSync(process.execPath), '-e', RELAY, launch, reach.join(',')] : [];
    // The private /tmp and /var/tmp are mounted before every bind: a tree bound below one of them first would be hidden by its tmpfs.
    return ['/usr/bin/env', [`--ignore-signal=${STOPS}`, BWRAP, '--unshare-user', '--unshare-pid', '--die-with-parent', ...binds,
      '--tmpfs', '/tmp', '--tmpfs', '/var/tmp', ...tools.flatMap((path) => ['--ro-bind', path, path]),
      '--proc', '/proc', '--dev', '/dev', ...readable.flatMap((path) => ['--ro-bind', path, path]), ...writable.flatMap((path) => ['--bind', path, path]),
      '--bind', launch, launch, ...reach.flatMap((port) => ['--ro-bind', relay(port), `${launch}/reach-${port}`]), '--unshare-net',
      '--', '/usr/bin/env', `--default-signal=${STOPS}`, '-u', 'PWD', `PATH=${path}`, `TMPDIR=${launch}`, ...relayed, command, ...args]];
  }
  throw new Error('No sandbox can confine the installed Claude Code to loopback here (sandbox-exec on macOS, bubblewrap on Linux).');
}

/** A launcher that runs `binary` confined, for a path the provider or the SDK starts itself, reaching the loopback ports `reach` names. */
export function confinedExecutable(binary: string, reach: readonly number[] = []): string {
  const [command, args] = confined(binary, [], OWN, { reach });
  const root = realpathSync(tmpdir());
  const quote = (value: string) => `'${value.replace(/'/gu, `'\\''`).split(OWN).join(`'"${OWN}"'`).split(HOME).join(`'"${HOME}"'`)
    .split(PWD).join(`'"${PWD}"'`)}'`;
  const path = join(mkdtempSync(join(tmpdir(), 'agen-ai-claude-confined-')), 'claude');
  // Each launch makes its own directory when it starts; on Linux its home and working directory must be the run's, and hold no socket.
  const guard = process.platform === 'linux' ? `for tree in "$HOME" "$PWD"; do case $(/usr/bin/realpath "$tree") in ${quote(root)}|${quote(root)}/*) ;; `
    + '*) echo "confined: $tree is outside the run\'s root" >&2; exit 1;; esac; done\n'
    + 'found=$(/usr/bin/find "$HOME" "$PWD" -xdev -type s -print -quit)\n'
    + '[ -z "$found" ] || { echo "confined: a tree bound for the launch holds a unix socket it did not create ($found)" >&2; exit 1; }\n' : '';
  writeFileSync(path, `#!/bin/sh\n${guard}own=$(/usr/bin/mktemp -d ${quote(join(root, 'agen-ai-claude-launch-XXXXXX'))}) || exit 1\n`
    + `exec ${[command, ...args].map(quote).join(' ')} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}
