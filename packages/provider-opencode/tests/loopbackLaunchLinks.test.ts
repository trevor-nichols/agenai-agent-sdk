// ------------------------------------------------------------------------------------------------
//                loopbackLaunchLinks.test.ts - Item 12's allowlist, every path judged, walked and bound as its links resolve (review 31 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { findCheckout } from './support/checkout.js';
import { launchLoopbackOnly, listenFixtureSocket } from './support/loopbackLaunch.js';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const ENV = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME! };
const skip = process.platform === 'linux' ? false : 'the bwrap launcher is Linux\'s';
const PROBE = `import net from 'node:net'; import { readdirSync } from 'node:fs';
const targets = JSON.parse(process.argv[process.argv.length - 1]);
const reach = (path) => new Promise((done) => { const s = net.connect(path); s.on('connect', () => { s.destroy(); done('connected'); }).on('error', (e) => done(e.code)); });
const list = (path) => { try { return readdirSync(path).sort(); } catch (e) { return e.code; } };
const out = { sockets: {}, listings: {} };
for (const path of targets.sockets) out.sockets[path] = await reach(path);
for (const path of targets.listings) out.listings[path] = list(path);
process.stdout.write(JSON.stringify(out));`;

async function report(child: ChildProcess): Promise<{ sockets?: Record<string, string>; listings?: Record<string, unknown> }> {
  let out = '';
  child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
  await new Promise((resolve) => child.once('exit', resolve));
  return JSON.parse(out) as { sockets?: Record<string, string>; listings?: Record<string, unknown> };
}
async function listen(path: string): Promise<Server> {
  const server = createServer((socket) => socket.end());
  await listenFixtureSocket(server, path);
  return server;
}

test('review31BLauncherItem12: a writable path that links into the checkout is refused; one that links elsewhere is bound by its real tree', { skip, timeout: 30_000 }, async () => {
  const checkout = findCheckout(PACKAGE);
  assert.ok(checkout, 'the socket witness belongs to a pnpm workspace');
  const witness = mkdtempSync(join(checkout, '.lb-'));
  const scene = mkdtempSync(join(tmpdir(), 'lb-links-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'lb-links-target-'));
  const relay = join(witness, 's');
  const server = createServer((socket) => socket.end());
  try {
    await listenFixtureSocket(server, relay);
    symlinkSync(PACKAGE, join(scene, 'into-checkout'));
    assert.throws(() => launchLoopbackOnly(process.execPath, ['-e', '0'], { env: ENV }, [join(scene, 'into-checkout')]), /is in the checkout, which no launch binds/u);
    symlinkSync(elsewhere, join(scene, 'elsewhere'));
    writeFileSync(join(elsewhere, 'note.txt'), 'bound by its real tree');
    const result = await report(launchLoopbackOnly(process.execPath, ['--input-type=module', '-e', PROBE,
      JSON.stringify({ sockets: [relay], listings: [join(scene, 'elsewhere'), elsewhere] })], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }, [join(scene, 'elsewhere')]).child);
    assert.deepEqual(result, { sockets: { [relay]: 'ENOENT' }, listings: { [join(scene, 'elsewhere')]: ['note.txt'], [elsewhere]: ['note.txt'] } });
  } finally {
    server.close();
    rmSync(witness, { recursive: true, force: true });
    rmSync(scene, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('review31BLauncherItem12: a writable path linking to a tree with a socket in it refuses the launch', { skip, timeout: 30_000 }, async () => {
  const [scene, target] = [mkdtempSync(join(tmpdir(), 'lb-links-')), mkdtempSync(join(tmpdir(), 'lb-links-target-'))];
  const server = await listen(join(target, 'agent.sock'));
  try {
    symlinkSync(target, join(scene, 'home'));
    assert.throws(() => launchLoopbackOnly(process.execPath, ['-e', '0'], { env: { ...ENV, HOME: join(scene, 'home') } }),
      /agent\.sock would be in reach, a socket the launch did not create/u);
  } finally {
    server.close();
    rmSync(scene, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});

test('review31BLauncherItem12: a socket beside a copied checkout file, and the rest of the checkout, are not there', { skip, timeout: 30_000 }, async () => {
  const checkout = findCheckout(PACKAGE);
  assert.ok(checkout, 'the probe and socket belong to a pnpm workspace');
  const scene = mkdtempSync(join(checkout, '.lb-'));
  const probe = join(scene, 'review31B-probe.mjs');
  const beside = join(scene, 's');
  const server = createServer((socket) => socket.end());
  try {
    writeFileSync(probe, PROBE);
    await listenFixtureSocket(server, beside);
    const result = await report(launchLoopbackOnly(process.execPath, [probe, JSON.stringify({ sockets: [beside], listings: [scene, checkout] })],
      { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).child);
    // The copy is bound at its own path: its directory holds it alone, and the checkout only the path to it.
    assert.deepEqual(result, { sockets: { [beside]: 'ENOENT' }, listings: { [scene]: [basename(probe)], [checkout]: [basename(scene)] } });
  } finally {
    server.close();
    rmSync(scene, { recursive: true, force: true });
  }
});

test('an argument linking to a checkout file is that file: copied into the launch\'s own workspace, nothing else of the checkout there', { skip, timeout: 30_000 }, async () => {
  const scene = mkdtempSync(join(tmpdir(), 'lb-links-'));
  const probe = join(PACKAGE, 'tests', 'review31B-linked-probe.mjs');
  writeFileSync(probe, PROBE);
  try {
    symlinkSync(probe, join(scene, 'probe.mjs'));
    const result = await report(launchLoopbackOnly(process.execPath, [join(scene, 'probe.mjs'), JSON.stringify({ sockets: [], listings: [dirname(probe), PACKAGE] })],
      { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).child);
    assert.deepEqual(result, { sockets: {}, listings: { [dirname(probe)]: ['review31B-linked-probe.mjs'], [PACKAGE]: ['tests'] } });
  } finally {
    rmSync(probe, { force: true });
    rmSync(scene, { recursive: true, force: true });
  }
});
