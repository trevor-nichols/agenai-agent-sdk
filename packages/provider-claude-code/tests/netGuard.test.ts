// ------------------------------------------------------------------------------------------------
//                netGuard.test.ts - Tests reach loopback only, the installed Claude Code with them (checklist 12)
// ------------------------------------------------------------------------------------------------
// The preload (tests/support/netGuard.ts) refuses a connection to any address but loopback, or to any
// name but `localhost`, before it starts and resolves no name for it, refuses every DNS query, and a
// loopback server is reached as ever. Every probe's target stays on the machine even with the guard off. On Linux the installed Claude Code runs under strace with CLAUDE_CODE_LOOPBACK_ENV, as the
// suite's own runs of it do: every address it connects to is loopback, none an abstract unix socket, and it sends no name lookup. Every
// launch of it is confined (tests/support/confinement.ts) so no unix socket can relay its traffic: a launch reaches the sockets it makes,
// never a host's or another launch's, and one whose bound trees hold a socket it did not create is refused. On Linux it has a network
// namespace of its own, and reaches a test's listener only when it names its port.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';

import { installedClaudeCode } from './support/claudeBinary.js';
import { claudeCodeTraceable } from './support/claudeTrace.js';
import { claudeCodeConfinable, claudeCodeLaunchDirectory, confined } from './support/confinement.js';
import { temporaryDirectory } from './support/harness.js';
import { CLAUDE_CODE_LOOPBACK_ENV, NET_GUARD_CODE } from './support/netGuard.js';

/** How a socket ended: its connection, or the error that ended it first. */
const outcome = (socket: net.Socket) => new Promise<string>((resolve) => {
  socket.once('connect', () => { socket.destroy(); resolve('connected'); });
  socket.once('secureConnect', () => { socket.destroy(); resolve('connected'); });
  socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
});

/**
 * A lookup that never asks the system: it answers a closed loopback port. With it, and with `0.0.0.0` (which both kernels connect to
 * locally), a numeric name (resolved with no query) and resolvers pointed at a closed loopback port, no probe here can leave the
 * machine even with the guard removed; each asserts the guard's own refusal.
 */
const nowhere = (count: () => void) => ((_hostname: string, options: { all?: boolean }, callback: (error: null, ...found: unknown[]) => void) => {
  count();
  if (options?.all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
  else callback(null, '127.0.0.1', 4);
}) as unknown as typeof dns.lookup;

test('a connection or a DNS query beyond loopback is refused before it starts, with no name resolved for it; loopback is reached', async (t) => {
  let lookups = 0;
  const lookup = nowhere(() => { lookups += 1; });
  const refused = [
    await outcome(net.connect({ host: 'anthropic-net-guard.invalid', port: 9, lookup })),
    await outcome(net.connect({ host: '0.0.0.0', port: 9 })),
    await outcome(net.connect(9, '0.0.0.0')),
    await outcome(tls.connect({ host: 'anthropic-net-guard.invalid', port: 9, lookup })),
  ];
  assert.deepEqual(refused, Array(4).fill(NET_GUARD_CODE));
  assert.equal(lookups, 0, 'no name was resolved');
  // Port 9 is one fetch refuses itself (the Fetch standard's bad ports); 47 is not, and nothing listens there.
  const fetched = await fetch('http://0.0.0.0:47/v1/messages', { method: 'POST' }).then(() => 'answered', (error: { cause?: { code?: string } }) => error.cause?.code);
  assert.equal(fetched, NET_GUARD_CODE);
  await assert.rejects(dns.promises.lookup('192.0.2.1'), { code: NET_GUARD_CODE });
  // Every resolver, the module's own after `setServers` binds its functions again, each pointed at a closed loopback port.
  const servers = dns.getServers();
  t.after(() => dns.setServers(servers));
  dns.setServers(['127.0.0.1:9']);
  await assert.rejects(new Promise((resolve, reject) => dns.resolve4('statsig.anthropic-net-guard.invalid', (error, found) => (error ? reject(error) : resolve(found)))),
    { code: NET_GUARD_CODE });
  const resolver = new dns.promises.Resolver();
  resolver.setServers(['127.0.0.1:9']);
  await assert.rejects(resolver.resolve4('statsig.anthropic-net-guard.invalid'), { code: NET_GUARD_CODE });
  const udp = dgram.createSocket('udp4');
  t.after(() => udp.close());
  assert.throws(() => udp.send('query', 9, '0.0.0.0'), { code: NET_GUARD_CODE });
  const server = net.createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as net.AddressInfo;
  assert.deepEqual([await outcome(net.connect(port, '127.0.0.1')), await outcome(net.connect({ host: 'localhost', port, family: 4 }))], ['connected', 'connected']);
});

test('a unix socket connection outside the run\'s temporary root is refused, an abstract one always, however it is named; one under the root is reached', async (t) => {
  // Every refused target is a socket no one serves, so even without the guard nothing would leave the machine.
  const directory = await mkdtemp(join(tmpdir(), 'net-guard-unix-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outside = '/var/run/agen-ai-net-guard-absent.sock';
  await symlink(outside, join(directory, 'link.sock'));
  const request = await new Promise<string>((resolve) => {
    http.get({ socketPath: outside, path: '/' }).on('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error')).on('response', () => resolve('answered'));
  });
  const refused = [
    await outcome(net.connect({ path: outside })),
    await outcome(net.connect(outside)),
    await outcome(net.connect({ path: relative(process.cwd(), outside) })),
    await outcome(net.connect({ path: join(directory, 'link.sock') })),
    await outcome(net.connect({ path: `\0agen-ai-net-guard-${process.pid}` })),
    request,
  ];
  assert.deepEqual(refused, Array(6).fill(NET_GUARD_CODE));
  const server = net.createServer((socket) => socket.end());
  const own = join(directory, 'own.sock');
  await new Promise<void>((resolve) => server.listen(own, resolve));
  t.after(() => server.close());
  assert.equal(await outcome(net.connect({ path: own })), 'connected');
});

const claude = installedClaudeCode();
test('the installed Claude Code, run with the loopback environment, connects to loopback only and looks up no name', {
  skip: !claudeCodeTraceable() || !claude ? 'needs strace (Linux) and the installed Claude Code' : false, timeout: 120_000 }, async (t) => {
  const root = await temporaryDirectory(t);
  const [home, project, temporary, trace] = [join(root, 'home'), join(root, 'project'), join(root, 'tmp'), join(root, 'net.trace')];
  for (const path of [join(home, '.claude'), project, temporary]) await mkdir(path, { recursive: true });
  // A throwaway home and XDG folders in the same command that runs the binary (D58).
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), TMPDIR: temporary,
    XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'), ANTHROPIC_API_KEY: 'sk-ant-api03-FAKE-0000-net-guard-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    CLAUDE_CODE_MAX_RETRIES: '0', ...CLAUDE_CODE_LOOPBACK_ENV };
  spawnSync('strace', ['-f', '-qq', '-o', trace, '-e', 'trace=connect,sendto,sendmsg', ...confined(claude!, ['-p', 'Hello.'], temporary, { cwd: project, env }).flat()],
    { cwd: project, env, stdio: 'ignore', timeout: 90_000 });
  const lines = (await readFile(trace, 'utf8')).split('\n');
  // An abstract unix address (strace's `sun_path=@"..."`) needs no file, so no bind keeps one out: it is beyond loopback.
  const addresses = lines.flatMap((line) => {
    const found = /sin_port=htons\((\d+)\), sin_addr=inet_addr\("([\d.]+)"\)/u.exec(line) ?? /sin6_port=htons\((\d+)\),.*?inet_pton\(AF_INET6, "([^"]+)"/u.exec(line);
    const abstract = /sun_path=@"([^"]*)"/u.exec(line);
    return found ? [`${found[2]}:${found[1]}`] : abstract ? [`@${abstract[1]}`] : [];
  });
  assert.ok(addresses.length > 0, 'Claude Code reached for the network at all');
  const beyond = addresses.filter((address) => !/^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+):/u.test(address) || address.endsWith(':53'));
  assert.deepEqual([...new Set(beyond)], [], 'every address is loopback, none an abstract unix socket, and no name lookup was sent');
  // A unix socket it reached is one of the run's own: none of the host's, which /run's masking hides.
  const sockets = lines.flatMap((line) => { const found = /sun_path="([^"]+)".*= 0$/u.exec(line); return found ? [found[1]!] : []; });
  assert.deepEqual(sockets.filter((path) => !path.startsWith(`${realpathSync(tmpdir())}/`)), [], 'no host unix socket was reached');
});

test('a confined launch reaches only the unix sockets it makes, and is refused where a tree it would reach holds one it did not', {
  skip: claudeCodeConfinable() ? false : 'needs sandbox-exec (macOS) or bubblewrap (Linux)', timeout: 60_000 }, async (t) => {
  const listen = async (path: string) => {
    const server = net.createServer((socket) => socket.end());
    await new Promise<void>((resolve) => server.listen(path, resolve));
    t.after(() => server.close());
  };
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME!, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR! };
  // A directory only one launch uses: its TMPDIR, and the one place its sockets may be.
  const launch = claudeCodeLaunchDirectory();
  /** What a confined program printed; a launch that does not exit 0 fails here with its status and stderr. */
  const ran = ([command, args]: [string, string[]]) => {
    const result = spawnSync(command, args, { encoding: 'utf8', env, timeout: 30_000, killSignal: 'SIGKILL' });
    assert.equal(result.status, 0, `the confined launch ended with ${result.status ?? result.signal ?? result.error?.message}: ${result.stderr}`);
    return result.stdout;
  };
  const probe = (code: string, own = claudeCodeLaunchDirectory()) => ran(confined(process.execPath, ['-e', code], own));
  const connect = (path: string) => `require('net').connect(${JSON.stringify(path)}).on('connect', () => { process.stdout.write('connected'); process.exit(0); })`
    + `.on('error', (error) => { process.stdout.write(error.code); process.exit(0); })`;
  // A socket the launch makes in its own directory is reached.
  const made = `const net = require('net'); const path = require('path').join(process.env.TMPDIR, 'made.sock'); net.createServer((s) => s.end())`
    + `.listen(path, () => net.connect(path).on('connect', () => { process.stdout.write('connected'); process.exit(0); }))`;
  assert.equal(probe(made), 'connected', 'a socket the launch made in its own directory is reached');
  assert.equal(probe('process.stdout.write(process.env.TMPDIR)', launch), launch, 'its TMPDIR is that directory, never the shared one');
  // One placed there before it starts is a socket it did not create: the launch is refused.
  const placed = claudeCodeLaunchDirectory();
  await listen(join(placed, 'placed.sock'));
  assert.throws(() => confined(process.execPath, ['-e', ''], placed), /holds a unix socket it did not create/u);
  // Anywhere else in the run's temporary root (another launch's) is refused on macOS, and on Linux not there at all.
  const sibling = join(await temporaryDirectory(t), 'sibling.sock');
  await listen(sibling);
  assert.equal(probe(connect(sibling)), process.platform === 'darwin' ? 'EPERM' : 'ENOENT', 'a socket outside the launch\'s own trees is out of reach');
  if (process.platform === 'linux') {
    // A home holding a socket is a tree bound for the launch: refused, read-only or not, since a bind never stops connect().
    const home = await temporaryDirectory(t);
    await listen(join(home, 'agent.sock'));
    assert.throws(() => confined(process.execPath, ['-e', ''], claudeCodeLaunchDirectory(), { env: { HOME: home } }), /holds a unix socket it did not create/u);
    // A program in a home's bin binds its own file, never its folder or the home above it: a socket beside it or elsewhere in that home is
    // not there.
    const elsewhere = await temporaryDirectory(t);
    await mkdir(join(elsewhere, 'bin'));
    await listen(join(elsewhere, 'docker.sock'));
    await listen(join(elsewhere, 'bin', 'agent.sock'));
    const program = join(elsewhere, 'bin', 'probe');
    await writeFile(program, `#!/bin/sh\n${JSON.stringify(realpathSync(process.execPath))} -e ${JSON.stringify(connect(join(elsewhere, 'docker.sock')))}\n`
      + `exec ${JSON.stringify(realpathSync(process.execPath))} -e ${JSON.stringify(connect(join(elsewhere, 'bin', 'agent.sock')))}\n`);
    await chmod(program, 0o755);
    assert.equal(ran(confined(program, [], claudeCodeLaunchDirectory())), 'ENOENTENOENT', 'a program\'s folder and ancestors are never bound');
  }
  // A socket outside the run's temporary root stands for a host's (Docker's, a local proxy's in /tmp): the sandbox refuses it on macOS, and
  // on Linux it is not there at all, the launch's /tmp being its own.
  const host = realpathSync(mkdtempSync('/tmp/agen-ai-host-socket-'));
  t.after(() => rmSync(host, { recursive: true, force: true }));
  await listen(join(host, 'relay.sock'));
  assert.equal(probe(connect(join(host, 'relay.sock'))), process.platform === 'darwin' ? 'EPERM' : 'ENOENT', 'a host socket is out of reach');
  if (process.platform === 'linux') {
    // Nothing of /run or /var/run, Docker's socket with them, is bound: the namespace holds only what its allowlist names.
    const inside = probe("const fs = require('fs'); process.stdout.write(JSON.stringify([...['/run', '/var/run', '/var/run/docker.sock', '/home'].map((path) => fs.existsSync(path)), fs.readdirSync('/var/tmp').length]))");
    assert.equal(inside, JSON.stringify([false, false, false, false, 0]), 'nothing of /run, /var/run or /home, and a private /var/tmp');
    // A host process's root is no way back to the host's files: the launch's /proc lists only its own PID namespace, so it is not there.
    assert.equal(probe(connect(`/proc/${process.pid}/root${join(host, 'relay.sock')}`)), 'ENOENT', 'no host socket through a host process\'s root');
  }
  const listener = net.createServer((socket) => socket.end('reached'));
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  t.after(() => listener.close());
  const { port } = listener.address() as net.AddressInfo;
  const dial = `require('net').connect(${port}, '127.0.0.1').on('data', (data) => process.stdout.write(String(data))).on('end', () => process.exit(0))`
    + `.on('error', (error) => { process.stdout.write(error.code); process.exit(0); })`;
  if (process.platform === 'linux') {
    // A network namespace of its own holds only its loopback: no host address, neither this process's loopback listener nor an abstract
    // unix socket of the host's (which needs no file, so no bind keeps it out).
    assert.equal(probe("process.stdout.write(Object.keys(require('os').networkInterfaces()).join(','))"), 'lo', 'only the namespace\'s own loopback');
    assert.equal(probe(dial), 'ECONNREFUSED', 'a host loopback listener the launch does not name is out of reach');
    const abstract = `\0agen-ai-abstract-${process.pid}`;
    await listen(abstract);
    assert.equal(probe(connect(abstract)), 'ECONNREFUSED', 'an abstract unix socket of the host\'s is out of reach');
  }
  // A listener the launch names is reached (on Linux through a unix socket bound into its directory, relayed inside its namespace), with
  // this process's event loop free to relay it.
  const [command, args] = confined(process.execPath, ['-e', dial], claudeCodeLaunchDirectory(), { reach: [port] });
  const named = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000, killSignal: 'SIGKILL' });
  let [heard, stderr] = ['', ''];
  named.stdout.on('data', (data: Buffer) => { heard += String(data); });
  named.stderr.on('data', (data: Buffer) => { stderr += String(data); });
  const [code, signal] = await once(named, 'exit') as [number | null, NodeJS.Signals | null];
  assert.equal(heard, 'reached', `a listener the launch names is reached (the launch ended with ${code ?? signal}: ${stderr})`);
});
