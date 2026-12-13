// ------------------------------------------------------------------------------------------------
//                networkGuard.test.ts - Every test process is refused anything past loopback before it leaves, and resolves no name - Dependencies: networkGuard
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

type Failure = (NodeJS.ErrnoException & { guarded?: boolean }) | null | undefined;
/** An error's code, marked when the guard itself refused: a closed port answers `ECONNREFUSED` too. */
const by = (error: Failure) => (error?.guarded === true ? `${error.code} by the guard` : `${error?.code ?? 'no error'} elsewhere`);

/** How a socket ends, and whether anything asked to resolve its name. */
async function refused(socket: net.Socket, resolved: () => boolean) {
  const [error] = await once(socket, 'error') as [Failure];
  return { error: by(error), resolved: resolved() };
}

test('the network guard is loaded in every test process, with the home guard', () => {
  assert.equal((globalThis as { __agenAiCodexNetworkGuard?: boolean }).__agenAiCodexNetworkGuard, true);
});

// Every probe below also fails on this host without the guard, so a guard that stopped refusing sends nothing out: an
// address connect binds a local address the host lacks, a name has a lookup that fails, TCP cannot reach the broadcast
// address, a datagram to it needs a flag never set, an address literal resolves locally, and resolvers point at a closed
// loopback port.
const ABSENT_LOCAL = '203.0.113.10';
const BROADCAST = '255.255.255.255';

test('a connect to another host, by address or by name, plain or TLS, is refused before any name is resolved', async () => {
  let resolved = false;
  const lookup: net.LookupFunction = (_name, _options, callback) => { resolved = true; callback(new Error('resolved'), '', 4); };
  const outcomes = await Promise.all([
    refused(net.connect({ host: '203.0.113.9', port: 443, localAddress: ABSENT_LOCAL }), () => resolved),
    refused(net.connect({ host: 'api.openai.com', port: 443, lookup }), () => resolved),
    refused(tls.connect({ host: 'chatgpt.com', port: 443, lookup }), () => resolved),
    refused(net.connect(443, BROADCAST), () => resolved),
  ]);
  assert.deepEqual(outcomes, Array(4).fill({ error: 'ECONNREFUSED by the guard', resolved: false }));
});

test('fetch, a datagram and a name lookup toward another host are refused too', async (t) => {
  const servers = dns.getServers();
  dns.setServers(['127.0.0.1:9']);
  dns.promises.setServers(['127.0.0.1:9']);
  t.after(() => { dns.setServers(servers); dns.promises.setServers(servers); });
  const fetched = await fetch(`https://${BROADCAST}/backend-api/codex`).then(() => 'answered', (error: Error & { cause?: Failure }) => by(error.cause));
  const socket = dgram.createSocket('udp4');
  const sent = await new Promise<string>((resolve) => { socket.send('x', 53, BROADCAST, (error) => resolve(by(error as Failure))); });
  socket.close();
  const looked = await new Promise<string>((resolve) => { dns.lookup('203.0.113.9', (error) => resolve(by(error))); });
  const promised = await dns.promises.resolve4('codex.invalid').then(() => 'resolved', (error: Failure) => by(error));
  const resolver = new dns.promises.Resolver();
  resolver.setServers(['127.0.0.1:9']);
  const own = await resolver.resolve4('codex.invalid').then(() => 'resolved', (error: Failure) => by(error));
  const guarded = 'ECONNREFUSED by the guard';
  assert.deepEqual({ fetched, sent, looked, promised, own }, { fetched: guarded, sent: guarded, looked: guarded, promised: guarded, own: guarded });
});

test("an abstract Unix address, or a Unix socket outside the tests' temporary root, is refused however it is named, while one inside the root still connects", async (t) => {
  const abstract = `\0codex-guard-${process.pid}`;
  // Another process's socket, as a host's daemon or proxy would be: absent here, so only the guard can refuse it.
  const elsewhere = `/codex-guard-${process.pid}.sock`;
  const requested = new Promise<string>((resolve) => {
    http.get({ socketPath: elsewhere, path: '/' }).once('error', (error) => resolve(by(error as Failure)));
  });
  const outcomes = await Promise.all([
    refused(net.connect(abstract), () => false),
    refused(net.connect({ path: abstract }), () => false),
    refused(net.createConnection(abstract), () => false),
    refused(net.connect(elsewhere), () => false),
    refused(net.connect({ path: elsewhere }), () => false),
  ]);
  assert.deepEqual([...outcomes.map(({ error }) => error), await requested], Array(6).fill('ECONNREFUSED by the guard'));
  const directory = mkdtempSync(join(tmpdir(), 'codex-guard-'));
  const path = join(directory, 'own.sock');
  const server = net.createServer((socket) => socket.end('ok'));
  server.listen(path);
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => { rmSync(directory, { recursive: true, force: true }); resolve(); })));
  const [data] = await once(net.connect(path), 'data') as [Buffer];
  assert.equal(data.toString(), 'ok');
});

test("a Unix socket reached through a link in the tests' temporary root to a directory outside it is refused, as its real path is", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'codex-guard-link-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // A directory outside the root, as a host's daemon's would be; no socket is made there, so only the guard can refuse it.
  symlinkSync(dirname(fileURLToPath(import.meta.url)), join(directory, 'outside'));
  const { error } = await refused(net.connect(join(directory, 'outside', `codex-guard-${process.pid}.sock`)), () => false);
  assert.equal(error, 'ECONNREFUSED by the guard');
});

test('loopback still connects', async (t) => {
  const server = net.createServer((socket) => socket.end('ok'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as net.AddressInfo;
  const client = net.connect({ host: '127.0.0.1', port });
  const [data] = await once(client, 'data') as [Buffer];
  assert.equal(data.toString(), 'ok');
  client.destroy();
});
