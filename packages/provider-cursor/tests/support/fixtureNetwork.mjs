// @ts-check
// ------------------------------------------------------------------------------------------------
//                fixtureNetwork.mjs - An offline network for replays, without the host's resolver
// ------------------------------------------------------------------------------------------------

import net from 'node:net';

const key = Symbol.for('agenai.cursor.test.offlineNetworkAttempts');
/** @type {{ kind: string, host: string }[]} */
const attempts = Reflect.get(globalThis, key) ?? [];
const installed = Reflect.has(globalThis, key);
Reflect.set(globalThis, key, attempts);

/** @param {string} host */
const loopback = (host) => ['', 'localhost', '::1'].includes(host) || /^127\./u.test(host);

/** @param {string} kind @param {string} host */
function offline(kind, host) {
  attempts.push({ kind, host });
  return Object.assign(new Error(`getaddrinfo ENOTFOUND ${host} (the Cursor fixture is offline)`),
    { code: 'ENOTFOUND', errno: -3008, syscall: 'getaddrinfo', hostname: host });
}

/** Every non-loopback host a replay tried to reach; none reached the host's resolver or network. */
export function offlineNetworkAttempts() { return [...attempts]; }

if (!installed) {
  // The SDK exchanges its key and sends telemetry to api2.cursor.sh. A replay answers both as an
  // offline host. Every connection, through net, tls, http, http2 or fetch, starts at
  // Socket#connect, which is refused before Node loads its resolver; importing node:dns alone
  // would read the host's resolver configuration.
  const fetch = globalThis.fetch;
  globalThis.fetch = async function (input, init) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    const host = url.hostname.replace(/^\[|\]$/gu, '');
    if (!loopback(host)) throw new TypeError('fetch failed', { cause: offline('fetch', host) });
    return Reflect.apply(fetch, this, [input, init]);
  };
  const connect = net.Socket.prototype.connect;
  Reflect.set(net.Socket.prototype, 'connect', /** @this {net.Socket} */ function (/** @type {any[]} */ ...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = first && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
    const host = String(options.host ?? 'localhost').replace(/^\[|\]$/gu, '');
    if (options.path !== undefined || loopback(host)) return Reflect.apply(connect, this, args);
    process.nextTick(() => this.destroy(offline('connect', host)));
    return this;
  });
}
