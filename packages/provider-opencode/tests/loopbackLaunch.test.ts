// ------------------------------------------------------------------------------------------------
//                loopbackLaunch.test.ts - What tests start through the loopback launcher reaches only loopback and resolves no name (item 12)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import { findCheckout } from './support/checkout.js';
import { installBinds, launchLoopbackOnly, listenFixtureSocket } from './support/loopbackLaunch.js';
import { childNamespace, runsIn } from './support/processes.js';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME! };
/**
 * Connects to each `[host, port]` over TCP, and UDP-connects to TEST-NET-1, which sends nothing; on macOS, reaches for
 * mDNSResponder's socket, its name service; when named, looks up `localhost`, which the hosts file answers. Every target
 * stays on this machine, confined or not, and no name service is asked: the refusal the confinement gives tells them apart.
 */
const PROBE = `import dgram from 'node:dgram'; import dns from 'node:dns'; import net from 'node:net';
const [targets, names] = JSON.parse(process.argv[1]);
const outcome = (run) => new Promise((done) => { const timer = setTimeout(() => done('timeout'), 8000); run((result) => { clearTimeout(timer); done(result); }); });
const reach = (port, host) => outcome((done) => net.connect(port, host).on('connect', function () { this.destroy(); done('connected'); }).on('error', (error) => done(error.code)));
const own = net.createServer((socket) => socket.end()); await new Promise((resolve) => own.listen(0, '127.0.0.1', resolve));
const report = { loopback: await reach(own.address().port, '127.0.0.1'), outward: [] };
for (const [host, port] of targets) report.outward.push(await reach(port, host));
report.datagram = await outcome((done) => { const udp = dgram.createSocket('udp4');
  udp.on('error', (error) => { udp.close(); done(error.code); }); udp.connect(9, '192.0.2.1', (error) => { udp.close(); done(error ? error.code : 'connected'); }); });
if (process.platform === 'darwin') {
  report.resolverDoor = await outcome((done) => net.connect('/private/var/run/mDNSResponder').on('connect', function () { this.destroy(); done('connected'); }).on('error', (error) => done(error.code)));
}
if (names) {
  report.localhost = await outcome((done) => dns.lookup('localhost', (error) => done(error ? error.code : 'resolved')));
}
own.close(); process.stdout.write(JSON.stringify(report));`;

async function finished(child: ChildProcess): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let [stdout, stderr] = ['', ''];
  child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  return { code, stdout, stderr };
}

const probe = async (child: ChildProcess) => {
  const { code, stdout, stderr } = await finished(child);
  assert.equal(code, 0, stderr);
  return JSON.parse(stdout) as { loopback: string; outward: string[]; datagram: string; resolverDoor?: string; localhost?: string };
};
const args = (targets: readonly (readonly [string, number])[], names: boolean) => ['--input-type=module', '-e', PROBE, JSON.stringify([targets, names])];
/** The refusal a confinement gives: the sandbox's denial on macOS, a namespace without the route on Linux. */
const DENIED = process.platform === 'darwin' ? 'EPERM' : 'ENETUNREACH';


test('a process the loopback launcher starts reaches its own loopback and nothing beyond this machine, and resolves no name', { timeout: 60_000 }, async () => {
  // This machine's own address, where a listener waits: an unconfined process reaches it without leaving the machine.
  const lan = Object.values(networkInterfaces()).flat().find((entry) => entry && !entry.internal && entry.family === 'IPv4')?.address;
  const listener = createServer((socket) => socket.end());
  if (lan) await new Promise<void>((resolve) => listener.listen(0, lan, resolve));
  try {
    const own = lan ? [[lan, (listener.address() as { port: number }).port] as const] : [];
    // Unconfined, each probe is allowed and stays on this machine: the UDP connect sends nothing.
    const unconfined = await probe(spawn(process.execPath, args(own, false), { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }));
    assert.deepEqual(unconfined.outward, own.map(() => 'connected'), 'unconfined, this machine\'s own address is reachable');
    assert.equal(unconfined.datagram, 'connected');
    if (process.platform === 'darwin') assert.equal(unconfined.resolverDoor, 'connected');
    const confined = await probe(launchLoopbackOnly(process.execPath, args(own, true), { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).child);
    assert.equal(confined.loopback, 'connected');
    assert.equal(confined.datagram, DENIED, 'a UDP connect beyond this machine is refused by the confinement');
    // A network namespace holds no other address of this machine; macOS's sandbox counts them as its localhost.
    for (const outcome of confined.outward) assert.equal(outcome, process.platform === 'darwin' ? 'connected' : DENIED);
    // No name resolves: macOS's name service is mDNSResponder, and on Linux every name server is beyond loopback.
    if (process.platform === 'darwin') assert.equal(confined.resolverDoor, 'EPERM', 'mDNSResponder is out of reach');
    assert.equal(confined.localhost, 'resolved');
  } finally {
    listener.close();
  }
});

/** Connects to a Unix socket the test serves (a host socket), and to one it creates in its own `TMPDIR`. */
const SOCKETS = `import net from 'node:net'; import { join } from 'node:path';
const reach = (path) => new Promise((done) => net.connect(path).on('connect', function () { this.destroy(); done('connected'); }).on('error', (error) => done(error.code)));
const own = net.createServer((socket) => socket.end()); const path = join(process.env.TMPDIR, 'own.sock');
await new Promise((resolve) => own.listen(path, resolve));
const host = process.argv[1].startsWith('@') ? '\\0' + process.argv[1].slice(1) : process.argv[1];
const report = { own: await reach(path), host: await reach(host) };
own.close(); process.stdout.write(JSON.stringify(report));`;
/** Every directory a case below makes, removed after its case and, whatever ended the run, as the file ends. */
const made = new Set<string>();
after(() => { for (const directory of made) rmSync(directory, { recursive: true, force: true }); });
const fresh = (prefix: string) => {
  const directory = mkdtempSync(prefix);
  made.add(directory);
  return directory;
};

/**
 * Host sockets that can relay traffic, each where a host service keeps one, and the confinement's refusal: on macOS
 * anywhere outside the launch (the sandbox's denial); on Linux, an allowlist (review 29 B), not there at all: the one
 * `DOCKER_HOST` names, one beside the launch's directory, under `/tmp`, `/var/tmp` and `/run` where writable, one outside
 * all of them, one inside the checkout, which no launch binds (review 30 B), and an abstract one, which the launch's own
 * network namespace keeps out (`@` names it to the probe). Each directory is made as its case runs.
 */
function hostSockets(): { make: () => string; name: string; docker: boolean; refused: readonly string[] }[] {
  const at = (prefix: string, name: string, docker: boolean, refused: readonly string[]) => ({ make: () => fresh(prefix), name, docker, refused });
  if (process.platform === 'darwin') return [at(join(tmpdir(), 'host-'), 'host.sock', false, ['EPERM'])];
  const checkout = findCheckout(PACKAGE);
  assert.ok(checkout, 'the socket witness belongs to a pnpm workspace');
  // An allowlist (review 28 B): beside the launch's own directory and under `/tmp` a host socket is not there at all.
  const sockets = [at(join(tmpdir(), 'docker-'), 'docker.sock', true, ['ECONNREFUSED', 'ENOTSOCK', 'ENOENT']),
    at(join(tmpdir(), 'beside-'), 'relay.sock', false, ['ENOENT']), at('/tmp/lb-elsewhere-', 'relay.sock', false, ['ENOENT']),
    at('/var/tmp/lb-elsewhere-', 'relay.sock', false, ['ENOENT']), at(join(checkout, '.lb-'), 's', false, ['ENOENT']),
    { make: () => '', name: `@lb-abstract-${process.pid}`, docker: false, refused: ['ECONNREFUSED', 'ENOENT'] }];
  for (const candidate of [process.env.XDG_RUNTIME_DIR, '/run', dirname(realpathSync(tmpdir()))]) {
    if (!candidate?.startsWith('/') || candidate === '/') continue;
    try {
      accessSync(candidate, constants.W_OK);
      sockets.push(at(join(candidate, 'lb-host-'), 'host.sock', false, ['ENOENT']));
    } catch { /* not writable */ }
  }
  return sockets;
}

test('a process the loopback launcher starts reaches Unix sockets in its own temporary directory, never a host socket that could relay traffic', { timeout: 30_000 }, async () => {
  for (const { make, name, docker, refused } of hostSockets()) {
    const directory = make();
    const path = directory ? join(directory, name) : name;
    const host = createServer((socket) => socket.end());
    const before = process.env.DOCKER_HOST;
    try {
      await listenFixtureSocket(host, path.startsWith('@') ? `\0${path.slice(1)}` : path);
      if (docker) process.env.DOCKER_HOST = `unix://${path}`;
      const sockets = (child: ChildProcess) => probe(child) as unknown as Promise<{ own: string; host: string }>;
      const own = mkdtempSync(join(tmpdir(), 'own-'));
      try {
        const unconfined = await sockets(spawn(process.execPath, ['--input-type=module', '-e', SOCKETS, path], { env: { ...ENV, TMPDIR: own }, stdio: ['ignore', 'pipe', 'pipe'] }));
        assert.deepEqual(unconfined, { own: 'connected', host: 'connected' }, `unconfined, ${path} is reachable`);
      } finally {
        rmSync(own, { recursive: true, force: true });
      }
      // Where bwrap cannot make the sandbox, the launch itself is refused.
      let launch: ReturnType<typeof launchLoopbackOnly>;
      try {
        launch = launchLoopbackOnly(process.execPath, ['--input-type=module', '-e', SOCKETS, path], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        assert.match(String(error), /bwrap cannot make a sandbox here/u);
        continue;
      }
      const confined = await sockets(launch.child);
      assert.equal(confined.own, 'connected', 'the launch\'s own socket');
      assert.ok(refused.includes(confined.host), `${path}: ${confined.host}`);
    } finally {
      if (before === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = before;
      host.close();
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  }
});

/** A home whose `bin` holds a tool that runs its arguments, a socket and a file beside it, and a package naming its own tool. */
function installs() {
  const root = realpathSync(fresh(join(tmpdir(), 'lb-installs-')));
  const tool = (path: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
    return path;
  };
  const home = join(root, 'home');
  const homeTool = tool(join(home, 'bin', 'tool'));
  writeFileSync(join(home, 'notes.txt'), 'the home\'s own file');
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: 'a-home', bin: { other: 'other.js' } }));
  const pkg = join(root, 'pkg');
  const packaged = tool(join(pkg, 'bin', 'tool'));
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'a-tool', bin: { tool: 'bin/tool' } }));
  mkdirSync(join(root, 'links'));
  symlinkSync(packaged, join(root, 'links', 'tool'));
  return { root, home, homeTool, pkg, packaged, linked: join(root, 'links', 'tool') };
}

// Codex's review 35 B: a binary's own install, never an ancestor computed from its path (a tool in `~/bin` bound the home).
test('a binary is bound by its own install: its file, and its package only where that package\'s manifest names it', () => {
  const { home, homeTool, pkg, packaged, linked } = installs();
  assert.deepEqual(installBinds(homeTool), [[homeTool, homeTool]], `nothing of ${home} but the tool, though a manifest there names another`);
  assert.deepEqual(installBinds(linked), [[packaged, packaged], [packaged, linked], [pkg, pkg]]);
});

const linux = process.platform === 'linux' ? false : 'the bwrap launcher is Linux\'s';
test('a tool in a home\'s bin leaves the home\'s socket and files out of reach; a launch whose package holds a socket is refused', { skip: linux, timeout: 30_000 }, async () => {
  const { home, homeTool, pkg, linked } = installs();
  const servers = [createServer((socket) => socket.end()), createServer((socket) => socket.end())];
  await new Promise<void>((resolve) => servers[0]!.listen(join(home, 'docker.sock'), resolve));
  await new Promise<void>((resolve) => servers[1]!.listen(join(pkg, 'run.sock'), resolve));
  try {
    const script = 'import net from "node:net"; import { existsSync } from "node:fs"; import { join } from "node:path"; const home = process.env.LB_HOME; '
      + 'const host = await new Promise((done) => net.connect(join(home, "docker.sock")).on("connect", function () { this.destroy(); done("connected"); }).on("error", (error) => done(error.code))); '
      + 'process.stdout.write(JSON.stringify({ host, notes: existsSync(join(home, "notes.txt")), tool: existsSync(join(home, "bin", "tool")) }));';
    const { child } = launchLoopbackOnly(homeTool, [process.execPath, '--input-type=module', '-e', script], { env: { ...ENV, LB_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.deepEqual(await (probe(child) as unknown as Promise<Record<string, unknown>>), { host: 'ENOENT', notes: false, tool: true });
    assert.throws(() => launchLoopbackOnly(linked, [process.execPath, '-e', '0'], { env: ENV }), /run\.sock would be in reach, a socket the launch did not create/u);
  } finally {
    for (const server of servers) server.close();
  }
});
// Item 12 (review 30 B): a read-only bind leaves a socket in reach, so no bound tree may hold one, and the checkout is never bound.
test('a launch any tree it binds holds a socket in is refused; one naming a checkout directory too, never binding the checkout', { skip: linux, timeout: 30_000 }, async () => {
  const scene = fresh(join(tmpdir(), 'lb-scene-'));
  const host = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => host.listen(join(scene, 'relay.sock'), resolve));
  try {
    assert.throws(() => launchLoopbackOnly(process.execPath, ['-e', '0'], { env: ENV }, [scene]), /a socket the launch did not create/u);
    assert.throws(() => launchLoopbackOnly(process.execPath, ['-e', '0', join(PACKAGE, 'tests')], { env: ENV }), /is in the checkout/u);
    assert.throws(() => launchLoopbackOnly(process.execPath, ['-e', '0'], { env: ENV, cwd: PACKAGE }), /is in the checkout/u);
  } finally {
    host.close();
  }
  const { child, directory } = launchLoopbackOnly(process.execPath, ['-e', 'process.stdout.write(process.cwd())'], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  const { stdout } = await finished(child);
  assert.equal(stdout, directory, 'the launch runs in its own directory');
});

test('a server the loopback launcher starts is reached through the origin its launch gives for the one it reports, and stops with its launch, '
  + 'nothing of the launch left: its output ends, and on Linux no process of its own PID namespace remains', { timeout: 30_000 }, async () => {
  const server = 'const s = require("node:http").createServer((q, r) => r.end("reached")); s.listen(0, "127.0.0.1", () => '
    + 'console.log(`listening on http://127.0.0.1:${s.address().port}`));';
  const { child, reach } = launchLoopbackOnly(process.execPath, ['-e', server], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const origin = await new Promise<string>((resolve, reject) => {
      child.once('exit', () => reject(new Error('the server exited')));
      child.stdout!.on('data', (chunk: Buffer) => {
        const found = /listening on (http:\/\/127\.0\.0\.1:\d+)/u.exec(chunk.toString('utf8'));
        if (found) resolve(found[1]!);
      });
    });
    assert.equal(await (await fetch(await reach(origin))).text(), 'reached');
    const namespace = process.platform === 'linux' ? childNamespace(child.pid!) : undefined;
    if (process.platform === 'linux') assert.ok(namespace && namespace !== readlinkSync('/proc/self/ns/pid'), 'the launch has a PID namespace of its own');
    const ended = Promise.race([once(child.stdout!, 'end').then(() => true), new Promise((resolve) => setTimeout(resolve, 5_000, false).unref())]);
    child.kill('SIGTERM');
    assert.equal(await ended, true, 'the server\'s output ended with its launch');
    const left = () => namespace !== undefined && runsIn(namespace);
    for (const started = Date.now(); left() && Date.now() - started < 5_000;) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(left(), false, 'no process of the launch remains');
  } finally {
    child.kill('SIGTERM');
  }
});

// Codex's review 33 B: the one directory a launch's sockets may be in is made for it alone, never the shared temporary root.
test('each launch\'s socket directory is its own: made fresh and private, the child\'s TMPDIR, never the shared temporary root, removed as it exits', { timeout: 30_000 }, async () => {
  // Each child tells its TMPDIR and runs until its input ends, so its directory is there to read.
  const child = 'process.stdout.write(process.env.TMPDIR ?? ""); process.stdin.resume().on("end", () => process.exit(0));';
  const launches = [0, 1].map(() => launchLoopbackOnly(process.execPath, ['-e', child], { env: ENV, stdio: ['pipe', 'pipe', 'pipe'] }));
  try {
    const [first, second] = launches.map((launch) => launch.directory);
    assert.notEqual(first, second);
    for (const launch of launches) {
      const told = await new Promise<string>((resolve) => {
        let text = '';
        launch.child.stdout!.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); if (text.length >= launch.directory.length) resolve(text); });
        launch.child.once('exit', () => resolve(text));
      });
      assert.equal(told, launch.directory, 'the child\'s TMPDIR');
      assert.notEqual(launch.directory, realpathSync(tmpdir()));
      assert.equal(statSync(launch.directory).mode & 0o777, 0o700, `${launch.directory} is private`);
      const exited = new Promise((resolve) => launch.child.once('exit', resolve));
      launch.child.stdin!.end();
      await exited;
      for (const started = Date.now(); existsSync(launch.directory) && Date.now() - started < 5_000;) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(existsSync(launch.directory), false, 'removed as it exits');
    }
  } finally {
    for (const launch of launches) launch.child.kill('SIGTERM');
  }
});

test('review 28 B: only the loopback launcher starts a process under bwrap; a test names bwrap only to probe that it runs `true`', () => {
  const tests = fileURLToPath(new URL('.', import.meta.url));
  const files = [...readdirSync(tests).filter((name) => name.endsWith('.ts')).map((name) => join(tests, name)),
    ...readdirSync(join(tests, 'support')).filter((name) => name.endsWith('.ts') && name !== 'loopbackLaunch.ts').map((name) => join(tests, 'support', name))];
  const starts = files.flatMap((file) => readFileSync(file, 'utf8').split('\n').map((line, index) => [file, index + 1, line] as const))
    .filter(([file, , line]) => /['"]bwrap['"]/u.test(line) && !/['"]true['"]\]/u.test(line) && !file.endsWith('loopbackLaunch.test.ts'))
    .map(([file, line]) => `${file.slice(tests.length)}:${line}`);
  assert.deepEqual(starts, []);
});

test('the loopback launcher and network guard are test support only: no provider source, build entry or published file names them', () => {
  const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    (entry.isDirectory() ? sources(join(directory, entry.name)) : [join(directory, entry.name)]));
  const named = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"][^'"]*\/tests\/|loopback(?:Launch|Bridge|Network)|sandbox-exec|bwrap|unshare-net/u;
  assert.deepEqual(sources(join(PACKAGE, 'src')).filter((file) => named.test(readFileSync(file, 'utf8'))), []);
  const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as { files: string[]; exports: unknown };
  assert.deepEqual([...manifest.files, JSON.stringify(manifest.exports)].filter((entry) => entry.includes('tests')), []);
  const entries = /entry:\s*\[([^\]]*)\]/u.exec(readFileSync(join(PACKAGE, 'tsup.config.ts'), 'utf8'))![1]!.match(/'[^']*'/gu)!;
  assert.deepEqual(entries.filter((entry) => !/^'!?src\//u.test(entry)), []);
});
