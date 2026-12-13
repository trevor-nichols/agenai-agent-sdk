// ------------------------------------------------------------------------------------------------
//                networkGuard.mjs - No test process reaches past loopback: a connect, datagram or name lookup toward another host is refused before it leaves - Dependencies: none
// ------------------------------------------------------------------------------------------------

// Loaded by homeGuard.mjs, so every test process has it. A refused connect never resolves its name and never sends a
// packet: the socket fails on the next tick with `ECONNREFUSED`, as a closed port would. Loopback addresses,
// `localhost` and Unix sockets in the tests' temporary root pass. Any other Unix socket, by `path`, `socketPath` or a
// string alike, belongs to another process that could relay, and is refused; so is an abstract Unix address (Linux's
// leading NUL), which belongs to the network namespace rather than a directory. The installed Codex a few opt-in tests
// run is a separate program, which `installedCodex.ts` confines.

import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

const loopback = (host) => host === undefined || host === null || host === '' || String(host).toLowerCase() === 'localhost'
  || (net.isIPv4(host) && host.startsWith('127.')) || host === '::1' || /^::ffff:127\./iu.test(host)
  || host === '0.0.0.0' || host === '::';

function refusal(host) {
  return Object.assign(new Error(`The test network guard refused ${host}: tests reach loopback only.`), { code: 'ECONNREFUSED', guarded: true });
}

/** Node reads a string that is not a number as a Unix socket path, as `net.connect('/run/x.sock')` is. */
const pipeName = (value) => typeof value === 'string' && !/^\s*\d+\s*$/u.test(value);

const realpathNative = fs.realpathSync.native;
/** `path` with the real path of its nearest existing ancestor, as a socket not yet made has none of its own. */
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
/**
 * Whether `path` lies in the tests' temporary root, read as the connect is made, with every link followed: every
 * throwaway home, launch directory and fixture is there. Any other socket (Docker's, a desktop's, a proxy's), a link in
 * the root to one included, belongs to another process.
 */
const ownSocket = (path) => {
  const root = realOf(tmpdir());
  return realOf(path).startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === 'object' ? first
    : pipeName(first) ? { path: first } : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
  const path = options.path === undefined || options.path === null ? undefined : String(options.path);
  if (path !== undefined && !path.startsWith('\0') && ownSocket(path)) return connect.apply(this, args);
  if (path === undefined && loopback(options.host ?? 'localhost')) return connect.apply(this, args);
  const error = refusal(path === undefined ? options.host : path.startsWith('\0') ? `the abstract Unix address @${path.slice(1)}`
    : `the Unix socket ${path}, outside the tests' temporary root`);
  process.nextTick(() => this.destroy(error));
  return this;
};

for (const method of ['send', 'connect']) {
  const original = dgram.Socket.prototype[method];
  dgram.Socket.prototype[method] = function guardedDatagram(...args) {
    const host = args.find((argument, index) => index > 0 && typeof argument === 'string');
    if (host === undefined || loopback(host)) return original.apply(this, args);
    const error = refusal(host);
    const callback = args.findLast((argument) => typeof argument === 'function');
    if (callback) process.nextTick(() => callback(error));
    else process.nextTick(() => this.emit('error', error));
    return undefined;
  };
}

const LOOKUPS = ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx',
  'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse'];
const guardCallback = (original) => function guardedLookup(name, ...rest) {
  if (loopback(name)) return original.call(this, name, ...rest);
  const callback = rest.findLast((argument) => typeof argument === 'function');
  process.nextTick(() => callback?.(refusal(name)));
  return undefined;
};
const guardPromise = (original) => function guardedPromisedLookup(name, ...rest) {
  return loopback(name) ? original.call(this, name, ...rest) : Promise.reject(refusal(name));
};
// The module's functions are bound to the default resolver's methods, and `setServers` binds them again from the
// resolver prototypes: the guard wraps both, so neither a resolver of a test's own nor `setServers` sheds it.
for (const [target, guard] of [[dns, guardCallback], [dns.Resolver.prototype, guardCallback], [dns.promises, guardPromise], [dns.promises.Resolver.prototype, guardPromise]]) {
  for (const method of LOOKUPS) {
    const original = target[method];
    if (typeof original === 'function') target[method] = guard(original);
  }
}
syncBuiltinESMExports();
globalThis.__agenAiCodexNetworkGuard = true;
