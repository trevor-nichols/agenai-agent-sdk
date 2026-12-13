// ------------------------------------------------------------------------------------------------
//                fixtureHostReads.test.ts - Replays read no host network, resolver, files or git state
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { collect, events, turn } from './support.js';
import { fixtureScratchRoot } from './support/fixtureEnvironment.mjs';
import { local } from './support/installed.js';

const loopback = (address: string | undefined) => !address || address === '::1' || /^(::ffff:)?127\./u.test(address);
// Read through the preload's record, so only the fixture's own wiring can satisfy these tests.
const offlineNetworkAttempts = () =>
  [...(Reflect.get(globalThis, Symbol.for('agenai.cursor.test.offlineNetworkAttempts')) ?? [])] as { kind: string; host: string }[];

test("an installed SDK replay never reaches the host's resolver or network", async (t) => {
  const reached: string[] = [];
  const connect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (this: net.Socket, ...args: unknown[]) {
    this.once('connect', () => { if (!loopback(this.remoteAddress)) reached.push(String(this.remoteAddress)); });
    return Reflect.apply(connect, this, args);
  });
  const before = offlineNetworkAttempts().length;
  const installed = await local(t, async (send) => { await send({ type: 'text-delta', text: 'offline replay' }); });
  const session = await installed.instance.adapter.createSession(installed.input);
  const rows = events(await collect(session.startTurn(turn).outputs));
  assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
  assert.deepEqual(reached, []);
  // The SDK's key exchange with Cursor's backend is answered as an offline host.
  assert(offlineNetworkAttempts().slice(before).some(({ kind, host }) => kind === 'fetch' && host === 'api2.cursor.sh'));
  // Loading node:dns starts c-ares, which reads the host's resolver configuration.
  const loaded: unknown = Reflect.get(process, 'moduleLoadList');
  assert(Array.isArray(loaded) && loaded.includes('NativeModule net') && !loaded.includes('NativeModule dns'), "the replay loaded Node's resolver");
});

test('an installed SDK replay touches no file outside the fixture, the repository and the Node install', async (t) => {
  const touched = new Set<string>();
  const surfaces = [
    [fs, ['accessSync', 'existsSync', 'lstatSync', 'openSync', 'opendirSync', 'readdirSync', 'readFileSync', 'statSync',
      'access', 'exists', 'lstat', 'open', 'opendir', 'readdir', 'readFile', 'stat', 'createReadStream', 'watch']],
    [fsPromises, ['access', 'lstat', 'open', 'opendir', 'readdir', 'readFile', 'realpath', 'stat']],
  ] as const;
  for (const [surface, names] of surfaces) {
    for (const name of names) {
      const original = Reflect.get(surface, name) as (...args: unknown[]) => unknown;
      Reflect.set(surface, name, function (this: unknown, ...args: unknown[]) {
        const [path] = args;
        const value = path instanceof URL ? fileURLToPath(path) : Buffer.isBuffer(path) ? path.toString() : path;
        if (typeof value === 'string' && isAbsolute(value)) touched.add(value);
        return Reflect.apply(original, this, args);
      });
      t.after(() => { Reflect.set(surface, name, original); syncBuiltinESMExports(); });
    }
  }
  syncBuiltinESMExports();
  const installed = await local(t, async (send) => { await send({ type: 'text-delta', text: 'local replay' }); });
  const session = await installed.instance.adapter.createSession(installed.input);
  const rows = events(await collect(session.startTurn(turn).outputs));
  assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
  let repository = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(repository, 'pnpm-workspace.yaml'))) repository = dirname(repository);
  const roots = [fixtureScratchRoot, repository, dirname(dirname(process.execPath))].flatMap((root) => [root, realpathSync(root)]);
  const within = (parent: string, path: string) => { const offset = relative(parent, path); return !offset.startsWith('..') && !isAbsolute(offset); };
  // A root's ancestors are steps of its physical path; nothing beneath them is read.
  const allowed = (path: string) => path === '/dev/urandom' || roots.some((root) => within(root, path) || within(path, root));
  assert.deepEqual([...touched].filter((path) => !allowed(path)), []);
});

test("the recordings' /workspace is an absent directory inside the fixture, for files and child processes", async () => {
  const standIn = join(tmpdir(), 'recorded-workspace');
  assert.throws(() => statSync('/workspace'), { code: 'ENOENT', path: standIn });
  await assert.rejects(fsPromises.readFile('/workspace/.cursor/mcp.json'), { code: 'ENOENT', path: join(standIn, '.cursor', 'mcp.json') });
  mkdirSync('/workspace');
  try {
    const probe = ['-e', 'process.stdout.write(process.cwd())'];
    assert.equal(execFileSync(process.execPath, probe, { cwd: '/workspace' }).toString(), realpathSync(standIn));
    assert.equal((await promisify(execFile)(process.execPath, probe, { cwd: '/workspace' })).stdout, realpathSync(standIn));
  } finally { rmSync('/workspace', { recursive: true }); }
  assert(!existsSync(standIn));
});

test("git in a replay reads no system config and stops at the fixture's scratch root", () => {
  // A repository above the fixture's temporary root stands in for a host directory.
  const host = mkdtempSync(join(tmpdir(), 'cursor-host-repository-'));
  execFileSync('git', ['init', '--quiet', '--template=', host]);
  mkdirSync(join(host, 'tmp'));
  const preload = fileURLToPath(new URL('./support/isolatedHome.mjs', import.meta.url));
  const probe = `const { execFileSync } = require('node:child_process');
    const workspace = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'workspace-'));
    let root = 'no repository';
    try { root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: workspace, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch {}
    const scopes = execFileSync('git', ['config', '--list', '--show-scope'], { cwd: workspace }).toString();
    process.stdout.write(JSON.stringify({ root, system: scopes.split('\\n').some((line) => line.startsWith('system')) }));`;
  const { AGEN_AI_CURSOR_FIXTURE_PID: _pid, ...inherited } = process.env;
  const result = JSON.parse(execFileSync(process.execPath, ['--import', preload, '-e', probe],
    { env: { ...inherited, TMPDIR: join(host, 'tmp') } }).toString()) as { root: string; system: boolean };
  assert.deepEqual(result, { root: 'no repository', system: false });
});
