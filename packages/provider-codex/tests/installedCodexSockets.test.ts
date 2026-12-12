// ------------------------------------------------------------------------------------------------
//                installedCodexSockets.test.ts - An installed-Codex launch reaches only the unix sockets it makes in its own temporary directory - Dependencies: installedCodex, socketProbe
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { installedCodexHome, loopbackOnly } from './support/installedCodex.js';

const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'support', 'socketProbe.mjs');

/** A listener in a process of its own, as a daemon that could relay would be: the launch did not make it. */
function daemon(path: string): Promise<() => void> {
  const child = spawn(process.execPath, ['-e', `require('node:net').createServer((c) => c.end()).listen(${JSON.stringify(path)}, () => process.stdout.write('up\\n'))`],
    { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((resolve, reject) => {
    child.stdout.once('data', () => resolve(() => child.kill()));
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`the listener at ${path} exited ${code} before it listened`)));
  });
}

const probed = (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => new Promise<{ tmpdir: string; outcomes: Record<string, string> }>((resolve, reject) => {
  const child = spawn(command, [...args], { env });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk; });
  child.once('error', reject);
  child.once('exit', (code) => { try { resolve(JSON.parse(out)); } catch { reject(new Error(`the probe exited ${code} with ${JSON.stringify(out)}`)); } });
});

/** Listeners for every path, or, when one fails to start, none left running. */
async function daemons(paths: readonly string[]): Promise<(() => void)[]> {
  const started = await Promise.allSettled(paths.map(daemon));
  const stops = started.flatMap((outcome) => outcome.status === 'fulfilled' ? [outcome.value] : []);
  const failed = started.find((outcome) => outcome.status === 'rejected');
  if (failed === undefined) return stops;
  for (const stop of stops) stop();
  throw failed.reason;
}

test("a launch reaches the sockets it makes in its own TMPDIR, and none another process made beside it, in /tmp, /var/tmp, /dev/shm or the user's TMPDIR", async (t) => {
  const fixture = await installedCodexHome('codex-sockets-');
  t.after(() => fixture.dispose());
  // Wherever the tests' own TMPDIR is (under /tmp or not), the directory beside the launch's home is no path of the launch's.
  const places: Record<string, string> = { beside: realpathSync(tmpdir()), varTmp: '/var/tmp', tmp: '/tmp' };
  if (process.platform === 'darwin') places.userTemporary = execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim();
  if (process.platform === 'linux') places.devShm = '/dev/shm';
  const directories = Object.fromEntries(Object.entries(places).map(([label, base]) => [label, mkdtempSync(join(realpathSync(base), 'codex-relay-'))]));
  t.after(() => { for (const directory of Object.values(directories)) rmSync(directory, { recursive: true, force: true }); });
  const sockets = Object.fromEntries(Object.entries(directories).map(([label, directory]) => [label, join(directory, 'relay.sock')]));
  const stops = await daemons(Object.values(sockets));
  t.after(() => { for (const stop of stops) stop(); });
  const env = { PATH: process.env.PATH, HOME: fixture.home, CODEX_HOME: fixture.codexHome };
  const targets = [...Object.values(sockets), 'own'];
  // The launch reads what it runs from its own paths: on Linux nothing else of the checkout is there.
  const probe = join(fixture.home, 'socketProbe.mjs');
  copyFileSync(PROBE, probe);
  const confined = await probed(...loopbackOnly(process.execPath, [probe, ...targets], fixture), env);
  const unconfined = await probed(process.execPath, [PROBE, ...targets], env);
  const named = (outcomes: Record<string, string>) => Object.fromEntries(Object.entries(sockets).map(([label, path]) => [label, outcomes[path] === 'connected']));
  assert.ok(confined.tmpdir.startsWith(join(fixture.home, '.launch-tmp-')), confined.tmpdir);
  assert.deepEqual({ confined: { ...named(confined.outcomes), own: confined.outcomes.own }, unconfined: named(unconfined.outcomes) }, {
    confined: { ...Object.fromEntries(Object.keys(sockets).map((label) => [label, false])), own: 'connected' },
    unconfined: Object.fromEntries(Object.keys(sockets).map((label) => [label, true])),
  });
});
