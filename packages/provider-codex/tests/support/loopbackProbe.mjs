// ------------------------------------------------------------------------------------------------
//                loopbackProbe.mjs - What a process reaches: its own loopback, and targets that cannot leave the machine whatever confines it - Dependencies: none
// ------------------------------------------------------------------------------------------------

import dgram from 'node:dgram';
import { readdirSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';

const outcome = (promise) => promise.then(() => 'connected', (error) => error.code ?? String(error));
const settled = (socket, resolve, reject) => {
  socket.once('connect', () => { socket.destroy(); resolve(); });
  socket.once('error', reject);
};
/** The broadcast address without `SO_BROADCAST`: the kernel refuses it before any packet is made. */
const BROADCAST = '255.255.255.255';
const tcp = outcome(new Promise((resolve, reject) => settled(net.connect({ host: BROADCAST, port: 9 }), resolve, reject)));
const udp = outcome(new Promise((resolve, reject) => {
  const socket = dgram.createSocket('udp4');
  socket.once('error', reject);
  socket.send('x', 9, BROADCAST, (error) => { socket.close(); if (error) reject(error); else resolve(); });
}));
const loopback = outcome(new Promise((resolve, reject) => {
  const server = net.createServer((socket) => socket.destroy());
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => settled(net.connect({ host: '127.0.0.1', port: server.address().port }),
    () => { server.close(); resolve(); }, (error) => { server.close(); reject(error); }));
}));
/** macOS's system resolver: connecting to its socket sends no query. */
const resolver = process.platform === 'darwin'
  ? outcome(new Promise((resolve, reject) => settled(net.connect('/var/run/mDNSResponder'), resolve, reject)))
  : undefined;
/** A daemon's socket outside the tests' temporary root, as one that relays would be: macOS's usbmuxd; on Linux, what `/run` holds. */
const daemon = process.platform === 'darwin'
  ? outcome(new Promise((resolve, reject) => settled(net.connect('/private/var/run/usbmuxd'), resolve, reject)))
  : undefined;
const runs = process.platform === 'linux' ? (() => {
  try {
    return readdirSync('/run').length;
  } catch (error) {
    // A view with no `/run` holds no daemon's socket there either.
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
})() : undefined;
/** Linux: the interfaces and IPv4 routes of this process's own network namespace. */
const rows = (path) => {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(2).filter(Boolean);
  } catch {
    return undefined;
  }
};
const interfaces = rows('/proc/self/net/dev')?.map((line) => line.trim().split(':')[0]);
const routes = rows('/proc/self/net/route')?.length;
/** What the test made for this launch's home, asked over HTTP end to end: its answer, or how the request failed. */
const listener = process.env.PROBE_LISTENER === undefined ? undefined : new Promise((resolve) => {
  const request = http.get(process.env.PROBE_LISTENER, (response) => {
    let body = '';
    response.on('data', (chunk) => { body += chunk; });
    response.on('end', () => resolve(`answered ${body}`));
  });
  request.setTimeout(2_000, () => request.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
  request.once('error', (error) => resolve(error.code ?? String(error)));
});
/** A loopback port the test listens on but did not give the launch, and on Linux an abstract socket the test made. */
const foreign = process.env.PROBE_FOREIGN === undefined ? undefined
  : outcome(new Promise((resolve, reject) => settled(net.connect({ host: '127.0.0.1', port: Number(process.env.PROBE_FOREIGN) }), resolve, reject)));
const abstract = process.env.PROBE_ABSTRACT === undefined ? undefined
  : outcome(new Promise((resolve, reject) => settled(net.connect(`\0${process.env.PROBE_ABSTRACT}`), resolve, reject)));
process.stdout.write(`${JSON.stringify({ loopback: await loopback, tcp: await tcp, udp: await udp, resolver: await resolver, daemon: await daemon, runs, interfaces, routes,
  listener: await listener, foreign: await foreign, abstract: await abstract })}\n`);
