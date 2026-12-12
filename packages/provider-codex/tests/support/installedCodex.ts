// ------------------------------------------------------------------------------------------------
//                installedCodex.ts - The one way tests run the installed Codex: a throwaway home, file stores, no network - Dependencies: none
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, copyFileSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { linuxLaunchView, SYSTEM_PATH, type LaunchPaths } from './linuxLaunchView.js';

/** A proxy that refuses every connection, so Codex and the tools it runs reach nothing beyond loopback. */
export const INSTALLED_CODEX_BLACKHOLE = 'http://127.0.0.1:9';
const PROXY_VARIABLES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const LOOPBACK = '127.0.0.1,localhost,::1';
/** Codex's own login and MCP OAuth stores stay files in the throwaway home, never the operating system keychain. */
export const INSTALLED_CODEX_STORES = 'cli_auth_credentials_store = "file"\nmcp_oauth_credentials_store = "file"\n';

export interface InstalledCodexHome {
  readonly base: string;
  readonly home: string;
  readonly codexHome: string;
  readonly work: string;
  readonly dispose: () => Promise<void>;
}

/** A throwaway `HOME` with its `CODEX_HOME` and a working directory, under one real temporary path. */
export async function installedCodexHome(prefix: string): Promise<InstalledCodexHome> {
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const [home, work] = [join(base, 'home'), join(base, 'work')];
  const codexHome = join(home, '.codex');
  await mkdir(codexHome, { recursive: true });
  await mkdir(work);
  return { base, home, codexHome, work, dispose: () => rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) };
}

/** `toml` as Codex's `config.toml` after the pinned stores; a fixture never chooses a store of its own. */
export async function writeInstalledCodexConfig(codexHome: string, toml = ''): Promise<void> {
  if (/^\s*(?:cli_auth_credentials_store|mcp_oauth_credentials_store)\s*=/mu.test(toml)) {
    throw new Error('An installed-Codex fixture keeps the pinned file stores.');
  }
  await writeFile(join(codexHome, 'config.toml'), `${INSTALLED_CODEX_STORES}${toml}`);
}

/** `extra`, then only `PATH`, the throwaway home, the blackholed proxies and no instance metadata, which `extra` cannot change. */
export function installedCodexEnvironment(home: string, codexHome: string, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return {
    ...extra, PATH: process.env.PATH, HOME: home, CODEX_HOME: codexHome,
    ...Object.fromEntries(PROXY_VARIABLES.map((name) => [name, INSTALLED_CODEX_BLACKHOLE])), NO_PROXY: LOOPBACK, no_proxy: LOOPBACK,
    AWS_EC2_METADATA_DISABLED: 'true',
  };
}

/** Refuses a home whose `config.toml` does not start with the pinned stores, so no launch can skip them. */
function assertPinned(codexHome: string): void {
  let config = '';
  try {
    config = readFileSync(join(codexHome, 'config.toml'), 'utf8');
  } catch {
    // A missing file is refused below.
  }
  if (!config.startsWith(INSTALLED_CODEX_STORES)) throw new Error('An installed Codex runs only behind writeInstalledCodexConfig, with both stores pinned to file.');
}

/** What one launch uses: its throwaway home, Codex's home in it, its working directory, and any path it writes. */
export type InstalledCodexScope = LaunchPaths;

/** A directory only this launch uses, made fresh in its throwaway home: its `TMPDIR`, and the one place its unix sockets may be. */
const launchTemporary = (scope: InstalledCodexScope) => mkdtempSync(join(realpathSync(scope.home), '.launch-tmp-'));

// ------------------------------------------------------------------------------------------------
//                The listeners a test runs for its launches
// ------------------------------------------------------------------------------------------------

/** A listener a test runs for the launches of one throwaway home, which reach it only as the launch gives it them. */
export interface InstalledCodexListener {
  /** Where a launch reaches it, `http://127.0.0.1:<port>`; nothing else of the test is there. */
  readonly url: string;
  readonly close: () => Promise<void>;
}

interface ListenerRoute {
  readonly port: number;
  readonly handler: RequestListener;
  readonly servers: Server[];
}

/** Each throwaway home's listeners, by its real path. */
const listenersOf = new Map<string, ListenerRoute[]>();
/** The first port a Linux launch's own loopback serves a listener on; its namespace holds nothing else. */
const NAMESPACE_PORT = 41_000;
const RELAY = fileURLToPath(new URL('./launchRelay.mjs', import.meta.url));

/**
 * An HTTP listener for the launches of `scope`'s home. On Linux each launch gets it as a unix socket in its own
 * directory, which `launchRelay.mjs` serves on 127.0.0.1 inside the launch's network namespace. On macOS it listens on
 * a port of this machine's loopback, the only kind the launch's Seatbelt profile admits.
 */
export async function installedCodexListener(scope: Readonly<{ home: string }>, handler: RequestListener): Promise<InstalledCodexListener> {
  const home = realpathSync(scope.home);
  const routes = listenersOf.get(home) ?? listenersOf.set(home, []).get(home)!;
  const servers: Server[] = [];
  let port = NAMESPACE_PORT + routes.length;
  if (process.platform !== 'linux') {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    servers.push(server);
  }
  const route = { port, handler, servers };
  routes.push(route);
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      routes.splice(routes.indexOf(route), 1);
      if (routes.length === 0) listenersOf.delete(home);
      await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    },
  };
}

/**
 * Linux: the relay in front of every launch's command, each listener of the home on a socket the test makes now in
 * `own`. It also gives the command back the signals bubblewrap ignores, so a stop reaches Codex as Codex.
 */
function relayed(own: string, routes: readonly ListenerRoute[]): string[] {
  const script = join(own, 'launchRelay.mjs');
  copyFileSync(RELAY, script);
  return [process.execPath, script, ...routes.map((route) => {
    const socket = join(own, `${route.port}.sock`);
    const server = createServer(route.handler);
    server.listen(socket);
    server.unref();
    route.servers.push(server);
    return `${route.port}=${socket}`;
  }), '--'];
}

// ------------------------------------------------------------------------------------------------
//                Confinement
// ------------------------------------------------------------------------------------------------

/**
 * Seatbelt refuses every network operation but the ports of the test's own listeners on loopback and the unix sockets
 * in the launch's own temporary directory: no other process's listener on this machine, no socket another process
 * made, in the shared per-user `TMPDIR` or anywhere else (a browser's, an editor's, Docker's, a proxy's, any of which
 * could relay), and not the system resolver's, so no name is looked up either. It counts this machine's own addresses
 * as `localhost`; what goes to them stays here.
 */
function loopbackProfile(own: string, ports: readonly number[]): string {
  const allowed = JSON.stringify(own);
  return [
    '(version 1)', '(allow default)', '(deny network*)',
    ...ports.map((port) => `(allow network-outbound (remote ip "localhost:${port}"))`),
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    `(allow network* (local unix-socket (subpath ${allowed})))`, `(allow network-outbound (remote unix-socket (subpath ${allowed})))`,
  ].join('\n');
}

/** Bubblewrap from the system's command directories alone: no `PATH` entry, a home's above all, is looked in. */
const bubblewrap = () => SYSTEM_PATH.map((directory) => join(directory, 'bwrap')).find((file) => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
});
/**
 * Bubblewrap ignores what a stop sends but SIGKILL, so it neither dies first nor passes the signal on: the stop
 * reaches every process of the launch's group, Codex among them, and the launch ends when Codex does.
 */
const IGNORING_STOPS = 'trap "" TERM INT HUP; exec "$0" "$@"';

/**
 * `command` as tests launch an installed native harness, loopback-only, its unix sockets and temporary files in a
 * directory of its own, reaching of the test only the listeners it made for the launch's home. On macOS it runs under
 * the Seatbelt profile above. On Linux every launch, the opt-in lane's included, runs under bubblewrap in the allowlist
 * `linuxLaunchView` builds, in network and process namespaces of its own, whose loopback bubblewrap brings up and which
 * end with it; the launch's group gets what a stop sends, and its exit is Codex's. Anywhere else no installed binary runs.
 * Tests only: the provider launches Codex as shipped.
 */
export function loopbackOnly(command: string, args: readonly string[], scope: InstalledCodexScope): [string, string[]] {
  const bwrap = process.platform === 'linux' ? bubblewrap() : undefined;
  if (process.platform !== 'darwin' && bwrap === undefined) {
    throw new Error('An installed Codex runs only loopback-only: in a network namespace (bubblewrap) on Linux, under a sandbox profile on macOS.');
  }
  const own = launchTemporary(scope);
  const routes = listenersOf.get(realpathSync(scope.home)) ?? [];
  if (process.platform === 'darwin') {
    return ['sandbox-exec', ['-p', loopbackProfile(own, routes.map(({ port }) => port)), '/usr/bin/env', `TMPDIR=${own}`, command, ...args]];
  }
  return ['/bin/sh', ['-c', IGNORING_STOPS, bwrap!, ...linuxLaunchView(own, scope, command), '--unshare-net', '--unshare-pid', '--die-with-parent', '--',
    ...relayed(own, routes), command, ...args]];
}

/**
 * Linux: a launch leads a process group of its own, as the provider runs Codex, and `kill` signals that group, so
 * Codex gets what the test sends; bubblewrap's `--die-with-parent` still ends it with the test process.
 */
function asLaunch<Child extends ChildProcess>(child: Child): Child {
  if (process.platform !== 'linux') return child;
  child.kill = (signal?: NodeJS.Signals | number) => {
    try {
      return process.kill(-child.pid!, signal ?? 'SIGTERM');
    } catch {
      return false;
    }
  };
  return child;
}
const launchOptions = () => ({ detached: process.platform === 'linux' });

/** `paths`: what the launch also reads and writes beside its homes and working directory (a server it runs, its output). */
export function spawnInstalledCodex(args: readonly string[], input: Readonly<{
  home: string; codexHome: string; cwd: string; env?: Readonly<Record<string, string>>; paths?: readonly string[];
}>): ChildProcessWithoutNullStreams {
  assertPinned(input.codexHome);
  const codex = asLaunch(spawn(...loopbackOnly('codex', args, input),
    { cwd: input.cwd, env: installedCodexEnvironment(input.home, input.codexHome, input.env), stdio: ['pipe', 'pipe', 'pipe'], ...launchOptions() }));
  // Unread, a full stderr pipe would stall Codex.
  codex.stderr.resume();
  return codex;
}

/**
 * `spawnInstalledCodex` under `strace -f`, writing each file and process call of Codex and its children to
 * `traceFile` (`%file` and `%process`, which hold `openat`, `open`, `stat`, `statx` and `execve`); Linux only.
 */
export function spawnTracedInstalledCodex(args: readonly string[], input: Readonly<{
  home: string; codexHome: string; cwd: string; traceFile: string; pathBefore?: readonly string[];
}>): ChildProcessWithoutNullStreams {
  assertPinned(input.codexHome);
  const env = installedCodexEnvironment(input.home, input.codexHome);
  if (input.pathBefore?.length) env.PATH = [...input.pathBefore, env.PATH].join(':');
  // Every connect and send fails, so a turn reaches no network whatever provider it names.
  const codex = spawn(...loopbackOnly('strace', ['-f', '-qq', '-y', '-s', '4096', '-e', 'trace=%file,%process,connect,sendto,sendmsg',
    '-e', 'inject=connect,sendto,sendmsg:error=ECONNREFUSED', '-o', input.traceFile, 'codex', ...args], { ...input, paths: [dirname(input.traceFile)] }),
    { cwd: input.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], ...launchOptions() });
  asLaunch(codex);
  codex.stderr.resume();
  return codex;
}

export function runInstalledCodex(args: readonly string[], input: Readonly<{
  home: string; codexHome: string; cwd: string; env?: Readonly<Record<string, string>>; paths?: readonly string[];
}>) {
  assertPinned(input.codexHome);
  return promisify(execFile)(...loopbackOnly('codex', args, input), { cwd: input.cwd, env: installedCodexEnvironment(input.home, input.codexHome, input.env) });
}

/** What the installed Codex's `--version` prints (`codex-cli 0.172.0`), from a pinned throwaway home. */
export async function installedCodexVersion(): Promise<string> {
  const scope = await installedCodexHome('codex-version-');
  try {
    await writeInstalledCodexConfig(scope.codexHome);
    return (await runInstalledCodex(['--version'], { ...scope, cwd: scope.work })).stdout.trim();
  } finally {
    await scope.dispose();
  }
}
