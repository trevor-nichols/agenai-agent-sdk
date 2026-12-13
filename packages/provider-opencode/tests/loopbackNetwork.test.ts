// ------------------------------------------------------------------------------------------------
//                loopbackNetwork.test.ts - The network guard refuses every connection and name beyond loopback, unresolved (item 12)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { launchLoopbackOnly } from './support/loopbackLaunch.js';

const GUARD = fileURLToPath(new URL('./support/loopbackNetwork.mjs', import.meta.url));
// Every target stays on this machine even with the guard off: `0.0.0.0` (this host) and names under `.invalid` at closed
// local ports, names answered by the attempt's own lookup (loopback, counted, never a name service), name servers set to a
// closed loopback port, and UDP connects, which send nothing. What the test reads is the guard's own refusal.
const ATTEMPTS = `import dgram from 'node:dgram'; import dns from 'node:dns'; import http from 'node:http'; import net from 'node:net'; import tls from 'node:tls';
let looked = 0;
const lookup = (hostname, options, callback) => {
  looked += 1;
  const done = typeof options === 'function' ? options : callback;
  const six = options?.family === 6 || options === 6;
  const [address, family] = six ? ['::1', 6] : ['127.0.0.1', 4];
  return options?.all ? done(null, [{ address, family }]) : done(null, address, family);
};
const outcome = (run) => new Promise((done) => { const timer = setTimeout(() => done('timeout'), 8000); run((result) => { clearTimeout(timer); done(result); }); });
const failed = (error) => error?.cause?.message ?? error?.message ?? 'succeeded';
const socket = (open) => outcome((done) => { const opened = open(); opened.on('connect', () => { opened.destroy(); done('connected'); }).on('error', (error) => done(error.message)); });
const freePort = (type) => new Promise((resolve) => { const s = type ? dgram.createSocket(type) : net.createServer();
  const bound = () => { const { port } = s.address(); s.close(() => resolve(port)); }; type ? s.bind(0, '127.0.0.1', bound) : s.listen(0, '127.0.0.1', bound); });
const [closed, closedUdp] = [await freePort(), await freePort('udp4')];
const servers = [\`127.0.0.1:\${closedUdp}\`];
const datagram = () => outcome((done) => { const udp = dgram.createSocket('udp4'); udp.send(Buffer.from('q'), closedUdp, '0.0.0.0', (error) => { udp.close(); done(error ? error.message : 'sent'); }); });
const own = net.createServer((client) => client.end()); await new Promise((resolve) => own.listen(0, '127.0.0.1', resolve));
const report = {
  loopback: [await socket(() => net.connect(own.address().port, '127.0.0.1')), await socket(() => net.connect({ port: own.address().port, host: 'localhost' }))],
  localhost: await outcome((done) => dns.lookup('localhost', (error) => done(error ? error.message : 'resolved'))),
};
if (process.argv[1] === 'forms') {
  // Whether the guard refused each host at once; a UDP connect sends nothing, and a name is answered by the lookup above.
  const refusedBy = (host) => new Promise((done) => {
    const udp = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4', lookup });
    const timer = setTimeout(() => { udp.close(); done(false); }, 500);
    const settle = (error) => { clearTimeout(timer); udp.close(); done(/tests reach only loopback/u.test(error?.message ?? '')); };
    udp.on('error', settle);
    udp.connect(closedUdp, host, settle);
  });
  report.refused = [];
  for (const host of JSON.parse(process.argv[2])) if (await refusedBy(host)) report.refused.push(host);
}
if (process.argv[1] === 'beyond') {
  Object.assign(report, {
    address: await socket(() => net.connect({ port: closed, host: '0.0.0.0', lookup })),
    name: await socket(() => net.connect({ port: closed, host: 'opencode.invalid', lookup })),
    tls: await socket(() => tls.connect({ port: closed, host: 'opencode.invalid', lookup })),
    http: await outcome((done) => http.get({ host: 'opencode.invalid', port: closed, lookup }, () => done('answered')).on('error', (error) => done(error.message))),
    fetch: await fetch(\`http://0.0.0.0:\${closed}/\`).then(() => 'answered', failed),
    udp: await datagram(),
    lookup: await outcome((done) => dns.lookup('opencode.invalid', (error) => done(error ? error.message : 'resolved'))),
    promised: await dns.promises.lookup('opencode.invalid').then(() => 'resolved', failed),
  });
  // dns.setServers rebinds the module's resolvers from the Resolver prototype: the guard holds there too.
  dns.setServers(servers);
  report.resolve = await outcome((done) => dns.resolve4('opencode.invalid', (error) => done(error ? error.message : 'resolved')));
  dns.promises.setServers(servers);
  report.promisedResolve = await dns.promises.resolve4('opencode.invalid').then(() => 'resolved', failed);
  const resolver = new dns.promises.Resolver();
  resolver.setServers(servers);
  report.resolver = await resolver.resolve4('opencode.invalid').then(() => 'resolved', failed);
  report.ports = { closed, closedUdp };
}
if (process.argv[1] === 'unix') {
  // A socket of the test's own, in its temporary root, and the host's: a path elsewhere, an HTTP socketPath, an abstract name.
  const { tmpdir } = await import('node:os');
  const local = \`\${tmpdir()}/r39-own.sock\`;
  const mine = net.createServer((client) => client.end()); await new Promise((resolve) => mine.listen(local, resolve));
  // Review 38 B: links in the temporary root, one to a host socket and one to the test's own.
  const { symlinkSync } = await import('node:fs');
  const [hostLink, ownLink] = [\`\${tmpdir()}/r40-host-link.sock\`, \`\${tmpdir()}/r40-own-link.sock\`];
  symlinkSync('/var/run/opencode-r39-host.sock', hostLink);
  symlinkSync(local, ownLink);
  Object.assign(report, {
    own: await socket(() => net.connect({ path: local })),
    ownLink: await socket(() => net.connect({ path: ownLink })),
    hostLink: await socket(() => net.connect({ path: hostLink })),
    path: await socket(() => net.connect({ path: '/var/run/opencode-r39-host.sock' })),
    string: await socket(() => net.connect('/run/opencode-r39-host.sock')),
    socketPath: await outcome((done) => http.get({ socketPath: '/var/run/opencode-r39-host.sock', path: '/' }, () => done('answered')).on('error', (error) => done(error.message))),
    abstract: await socket(() => net.connect({ path: '\\0opencode-r39-host' })),
  });
  mine.close();
}
report.looked = looked;
own.close(); process.stdout.write(JSON.stringify(report));`;

async function attempt(kind: 'loopback' | 'beyond' | 'forms' | 'unix', hosts: readonly string[] = []) {
  // Started confined as well, so that the guard's own refusals are what the test reads.
  const { child } = launchLoopbackOnly(process.execPath, ['--import', GUARD, '--input-type=module', '-e', ATTEMPTS, kind, JSON.stringify(hosts)],
    { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME! }, stdio: ['ignore', 'pipe', 'pipe'] });
  let [stdout, stderr] = ['', ''];
  child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  return { code, stderr, report: JSON.parse(stdout) as Record<string, unknown> };
}

test('the network guard lets a test reach loopback by address and by localhost, and exits cleanly when nothing went further', { timeout: 30_000 }, async () => {
  const { code, stderr, report } = await attempt('loopback');
  assert.deepEqual({ code, stderr, report }, { code: 0, stderr: '', report: { loopback: ['connected', 'connected'], localhost: 'resolved', looked: 0 } });
});

test('the network guard refuses TCP, TLS, HTTP, fetch, UDP and every lookup beyond loopback before resolving any name, and fails the process',
  { timeout: 30_000 }, async () => {
  const { code, stderr, report } = await attempt('beyond');
  const { loopback, localhost, looked, ports, ...refused } = report as Record<string, unknown> & { ports: { closed: number; closedUdp: number } };
  assert.deepEqual({ loopback, localhost, looked }, { loopback: ['connected', 'connected'], localhost: 'resolved', looked: 0 });
  for (const [kind, outcome] of Object.entries(refused)) {
    assert.match(String(outcome), /tests (?:reach only loopback|resolve no name but localhost)/u, kind);
  }
  assert.deepEqual(Object.keys(refused).sort(),
    ['address', 'fetch', 'http', 'lookup', 'name', 'promised', 'promisedResolve', 'resolve', 'resolver', 'tls', 'udp']);
  assert.equal(code, 1);
  for (const line of [`0.0.0.0:${ports.closed}`, `0.0.0.0:${ports.closedUdp}/udp`, `opencode.invalid:${ports.closed}`, 'lookup opencode.invalid',
    'resolve4 opencode.invalid']) assert.ok(stderr.includes(line), line);
});

test('the network guard lets through localhost, 127.0.0.0/8 and ::1 in each written form, and refuses every other name and address', { timeout: 30_000 },
  async () => {
  const loopback = ['localhost', 'localhost.', 'LOCALHOST', '127.0.0.1', '127.9.8.7', '::1', '[::1]', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1'];
  const beyond = ['opencode.invalid', 'evil.localhost', 'localhost.invalid', '128.0.0.1', '0.0.0.0', '::', '::2', '::ffff:192.0.2.1', '192.0.2.1'];
  const { report } = await attempt('forms', [...loopback, ...beyond]);
  assert.deepEqual(report.refused, beyond);
});

test('Codex 37 B and 38 B: the network guard lets a test reach a Unix socket in its temporary root, links resolved, and refuses one elsewhere by path, a link to it, by HTTP socketPath '
  + 'or by name, and an abstract one', { timeout: 30_000 }, async () => {
  const { code, report } = await attempt('unix');
  const { own, ownLink, hostLink, path, string, socketPath, abstract } = report as Record<string, string>;
  assert.deepEqual({ own, ownLink }, { own: 'connected', ownLink: 'connected' });
  for (const [kind, outcome] of Object.entries({ hostLink, path, string, socketPath, abstract })) assert.match(String(outcome), /tests reach only loopback/u, kind);
  assert.equal(code, 1);
});
