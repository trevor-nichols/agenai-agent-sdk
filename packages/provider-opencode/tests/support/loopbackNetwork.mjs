// ------------------------------------------------------------------------------------------------
//                loopbackNetwork.mjs - A test process reaches only loopback and its own Unix sockets: other addresses, names but localhost and host sockets refused (item 12)
// ------------------------------------------------------------------------------------------------

// Plain JavaScript, imported by the home guard before any test module: TCP and TLS (so HTTP and fetch), UDP, name
// lookups, and Unix sockets, which reach only the tests' temporary root (every launch directory is in it): a path, an
// HTTP `socketPath` and an abstract name (`\0…`) elsewhere are the host's. A refused attempt fails as an unreachable network would, before any name is looked up, and fails the process
// at its exit even where the caller ignores the error. Test support only; the provider never loads it.

import dgram from 'node:dgram';
import dns from 'node:dns';
import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';

const refused = new Set();

/** `localhost`, or an address in 127.0.0.0/8 or ::1 (as written, bracketed or IPv4-mapped); never a name to resolve. */
function loopbackHost(host) {
  const bare = String(host).replace(/^\[(.*)\]$/u, '$1').toLowerCase();
  if (bare === 'localhost' || bare === 'localhost.') return true;
  if (net.isIPv4(bare)) return bare.startsWith('127.');
  if (!net.isIPv6(bare)) return false;
  const normal = new URL(`http://[${bare}]/`).hostname;
  return normal === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/u.test(normal);
}

function unreachable(where) {
  refused.add(where);
  return Object.assign(new Error(`connect ENETUNREACH ${where}: tests reach only loopback`), { code: 'ENETUNREACH', syscall: 'connect' });
}

/** Where a socket's `connect` arguments point: a host and port, or a Unix socket's path (`unix`). */
function destination(args) {
  const [first, second] = args;
  const options = Array.isArray(first) ? first[0] : first;
  if (options && typeof options === 'object') return options.path ? { unix: String(options.path) } : { host: options.host || 'localhost', port: options.port };
  if (typeof options === 'string' && !/^\d+$/u.test(options)) return { unix: options };
  return { host: typeof second === 'string' ? second : 'localhost', port: options };
}

/**
 * Where `path` leads as the kernel walks it (review 34 B): component by component, each link followed where it stands,
 * so `l/..` is the parent of `l`'s target, never `l`'s own directory; a dangling link leads to its target, and a part
 * that does not exist yet ends the walk there, the rest as written. Nothing is folded before its links are resolved.
 */
function linked(path, depth = 0) {
  const parts = (isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`).split(sep);
  let current = sep;
  for (let index = 1; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === '' || part === '.') continue;
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = current === sep ? `${sep}${part}` : `${current}${sep}${part}`;
    const rest = parts.slice(index + 1).join(sep);
    let target;
    try {
      target = lstatSync(next).isSymbolicLink() ? readlinkSync(next) : undefined;
    } catch {
      return rest ? `${next}${sep}${rest}` : next;
    }
    if (target === undefined) {
      current = next;
      continue;
    }
    if (depth >= 32) return undefined;
    const followed = isAbsolute(target) ? target : `${current}${sep}${target}`;
    return linked(rest ? `${followed}${sep}${rest}` : followed, depth + 1);
  }
  return current;
}

/**
 * A Unix socket in the tests' temporary root once every link is resolved (review 38 B): a link there to a host socket
 * is that host socket. Never an abstract one, which no path holds.
 */
function ownSocket(path) {
  if (path.startsWith('\0') || path.startsWith('@')) return false;
  let root;
  try { root = realpathSync(tmpdir()); } catch { return false; }
  const full = linked(path);
  return full !== undefined && (full === root || full.startsWith(`${root}${sep}`));
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function connectLoopback(...args) {
  const target = destination(args);
  if (target.unix === undefined ? loopbackHost(target.host) : ownSocket(target.unix)) return connect.apply(this, args);
  const error = unreachable(target.unix === undefined ? `${target.host}:${target.port}` : `unix ${JSON.stringify(target.unix)}`);
  process.nextTick(() => this.destroy(error));
  return this;
};

/** A UDP send's or connect's address, after the message and its optional offset and length. */
function datagramTarget(args, from) {
  const rest = args.slice(from);
  const [port, address] = typeof rest[1] === 'number' ? [rest[2], rest[3]] : rest;
  return typeof port === 'number' ? { host: typeof address === 'string' ? address : 'localhost', port } : undefined;
}
for (const [method, from] of [['send', 1], ['connect', 0]]) {
  const original = dgram.Socket.prototype[method];
  dgram.Socket.prototype[method] = function datagramLoopback(...args) {
    const target = datagramTarget(args, from);
    if (target === undefined || loopbackHost(target.host)) return original.apply(this, args);
    const error = unreachable(`${target.host}:${target.port}/udp`);
    const callback = args.findLast((arg) => typeof arg === 'function');
    process.nextTick(() => (callback ? callback(error) : this.emit('error', error)));
    return undefined;
  };
}

const RESOLVERS = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr', 'resolveNs',
  'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse', 'lookupService'];
const refusal = (name) => Object.assign(new Error(`${name} ENOTFOUND: tests resolve no name but localhost`), { code: 'ENOTFOUND', hostname: name });
/** `lookup` answers localhost and any address, which asks no name service; every resolver call asks a name server, so each is refused. */
function guard(target, promised) {
  const lookup = target.lookup;
  if (typeof lookup === 'function') {
    target.lookup = function lookupLoopback(hostname, ...rest) {
      if (loopbackHost(hostname) || net.isIP(String(hostname)) !== 0) return lookup.call(this, hostname, ...rest);
      refused.add(`lookup ${hostname}`);
      if (promised) return Promise.reject(refusal(hostname));
      const callback = rest.findLast((arg) => typeof arg === 'function');
      process.nextTick(() => callback?.(refusal(hostname)));
      return {};
    };
  }
  for (const name of RESOLVERS.filter((method) => typeof target[method] === 'function')) {
    target[name] = function resolveRefused(hostname, ...rest) {
      refused.add(`${name} ${hostname}`);
      if (promised) return Promise.reject(refusal(hostname));
      const callback = rest.findLast((arg) => typeof arg === 'function');
      process.nextTick(() => callback?.(refusal(hostname)));
      return {};
    };
  }
}
guard(dns, false);
guard(dns.Resolver.prototype, false);
guard(dns.promises, true);
guard(dns.promises.Resolver.prototype, true);
syncBuiltinESMExports();

process.on('exit', () => {
  if (refused.size === 0) return;
  process.stderr.write(`Tests reached beyond loopback, which the network guard refused:\n${[...refused].sort().join('\n')}\n`);
  process.exitCode = 1;
});
