// ------------------------------------------------------------------------------------------------
//                netGuard.ts - Tests reach loopback only (checklist 12)
// ------------------------------------------------------------------------------------------------
// Preloaded into every test process (`pnpm test`): a TCP connection or UDP send to any address but
// loopback, or to any name but `localhost`, is refused before it starts, and no name is resolved for it; a unix socket connection
// (a `path`, an HTTP `socketPath`, which Node connects by `path`, or a bare path string) is refused unless it resolves under the run's
// temporary root, where the tests' own listeners and every launch's directory are, and an abstract one (`\0…`) always is;
// a lookup of any other name, and every DNS query, is refused too. The installed Claude Code is a Bun executable this preload
// never reaches, and run under a fake key it calls Anthropic's API and its feature-flag service whatever
// its base URL says, so every test that runs it hands it CLAUDE_CODE_LOOPBACK_ENV: its documented proxy
// variables name a closed loopback port, so whatever it would send beyond loopback goes there and is
// refused, with no name resolved for it (tests/netGuard.test.ts watches it do so on Linux).

import dgram from 'node:dgram';
import dns from 'node:dns';
import { readlinkSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

/** A closed loopback port: nothing listens on the discard service. */
const NOWHERE = 'http://127.0.0.1:9';
const LOOPBACK = '127.0.0.1,localhost,::1';
export const CLAUDE_CODE_LOOPBACK_ENV = Object.freeze({
  HTTPS_PROXY: NOWHERE, https_proxy: NOWHERE, HTTP_PROXY: NOWHERE, http_proxy: NOWHERE, ALL_PROXY: NOWHERE, all_proxy: NOWHERE,
  NO_PROXY: LOOPBACK, no_proxy: LOOPBACK,
});

export const NET_GUARD_CODE = 'ERR_TEST_NETWORK_REFUSED';
const loopback = (host: string) => {
  const name = host.toLowerCase().replace(/^\[(.*)\]$/u, '$1');
  return name === 'localhost' || name === '::1' || /^127\.\d+\.\d+\.\d+$/u.test(name) || /^::ffff:127\.\d+\.\d+\.\d+$/u.test(name);
};
const refusal = (target: string) => Object.assign(new Error(`Tests reach loopback only; refused ${target} (tests/support/netGuard.ts).`), { code: NET_GUARD_CODE });

/** The run's temporary root (homeGuard.ts makes it before this preload loads): the one tree a test's unix socket may be in. */
const SOCKET_ROOT = realpathSync(os.tmpdir());
/** Where `path` leads from the working directory: through every link, one to nothing included (as connect would follow it). */
function leadsTo(path: string, depth = 0): string {
  const absolute = resolve(path);
  try { return realpathSync(absolute); } catch { /* Not there, or a link to nothing. */ }
  let directory: string;
  try { directory = realpathSync(dirname(absolute)); } catch { return absolute; }
  const named = join(directory, basename(absolute));
  try { return depth < 40 ? leadsTo(resolve(directory, readlinkSync(named)), depth + 1) : named; } catch { return named; }
}
/** Whether a unix socket is the tests' own: under the run's root; an abstract one (`\0…`, the network namespace's) never is. */
function ownSocket(path: string): boolean {
  if (path.startsWith('\0')) return false;
  const real = leadsTo(path);
  return real === SOCKET_ROOT || real.startsWith(SOCKET_ROOT + sep);
}

/** What a `connect` call reaches: a host, or a local socket path. */
function connectTarget(args: readonly unknown[]): Readonly<{ host: string } | { path: string }> {
  const [first, second] = args;
  const options = Array.isArray(first) ? first[0] : first;
  if (options !== null && typeof options === 'object') {
    const { path, host } = options as { path?: unknown; host?: unknown };
    return typeof path === 'string' ? { path } : { host: typeof host === 'string' ? host : 'localhost' };
  }
  if (typeof options === 'string' && !/^\d+$/u.test(options)) return { path: options };
  return { host: typeof second === 'string' ? second : 'localhost' };
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(this: net.Socket, ...args: unknown[]) {
  const target = connectTarget(args);
  if ('path' in target ? ownSocket(target.path) : loopback(target.host)) return Reflect.apply(connect, this, args) as net.Socket;
  const error = refusal('path' in target ? `the unix socket ${JSON.stringify(target.path)}` : target.host);
  process.nextTick(() => this.destroy(error));
  return this;
} as typeof connect;

const lookup = dns.lookup;
dns.lookup = function guarded(hostname: string, ...rest: unknown[]) {
  if (loopback(hostname)) return Reflect.apply(lookup, dns, [hostname, ...rest]);
  const callback = rest.at(-1);
  if (typeof callback === 'function') process.nextTick(() => callback(refusal(hostname)));
} as typeof dns.lookup;
const promisedLookup = dns.promises.lookup;
dns.promises.lookup = (async (hostname: string, ...rest: unknown[]) => {
  if (!loopback(hostname)) throw refusal(hostname);
  return Reflect.apply(promisedLookup, dns.promises, [hostname, ...rest]);
}) as typeof dns.promises.lookup;
// Every DNS query: the module's functions, and the resolvers' prototypes, since `dns.setServers` binds the module's functions again
// from the default resolver and an application may make its own `Resolver`.
const RESOLVES = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs',
  'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'] as const;
const refuseByCallback = (hostname: string, ...rest: unknown[]) => {
  const callback = rest.at(-1);
  if (typeof callback === 'function') process.nextTick(() => callback(refusal(hostname)));
};
const refuseByPromise = async (hostname: string) => { throw refusal(hostname); };
for (const method of RESOLVES) {
  for (const target of [dns, dns.Resolver.prototype]) (target as unknown as Record<string, unknown>)[method] = refuseByCallback;
  for (const target of [dns.promises, dns.promises.Resolver.prototype]) (target as unknown as Record<string, unknown>)[method] = refuseByPromise;
}

const send = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function guarded(this: dgram.Socket, ...args: unknown[]) {
  const address = args.find((arg, index) => index > 0 && typeof arg === 'string') as string | undefined;
  if (address !== undefined && !loopback(address)) throw refusal(address);
  return Reflect.apply(send, this, args);
} as typeof send;

syncBuiltinESMExports();
