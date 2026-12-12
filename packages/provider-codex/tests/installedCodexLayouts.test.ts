// ------------------------------------------------------------------------------------------------
//                installedCodexLayouts.test.ts - On Linux a launch binds only where its command and Codex are installed, and refuses a bound socket - Dependencies: installedCodex, socketProbe
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

import { installedCodexHome, loopbackOnly } from './support/installedCodex.js';

const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'support', 'socketProbe.mjs');
const inLane = () => {
  try {
    const devices = readFileSync('/proc/self/net/dev', 'utf8').split('\n').slice(2).filter(Boolean);
    return devices.length === 1 && devices[0]!.trim().startsWith('lo:');
  } catch {
    return false;
  }
};
const ordinaryLinux = process.platform === 'linux' && !inLane();

async function listener(t: TestContext, path: string): Promise<void> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

const probed = (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => new Promise<Record<string, string>>((resolve, reject) => {
  const child = spawn(command, [...args], { env });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk; });
  child.once('error', reject);
  child.once('exit', (code) => { try { resolve((JSON.parse(out) as { outcomes: Record<string, string> }).outcomes); } catch { reject(new Error(`the probe exited ${code} with ${JSON.stringify(out)}`)); } });
});

test("a launch binds a hand-installed codex's file and a launcher's file, never the home or the directory above them", { skip: ordinaryLinux ? false : 'the ordinary Linux suite only' }, async (t) => {
  const fixture = await installedCodexHome('codex-layouts-');
  t.after(() => fixture.dispose());
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-layout-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  // A developer's home holding a release binary put in ~/bin by hand, and Docker's socket.
  const home = join(base, 'devhome');
  mkdirSync(join(home, 'bin'), { recursive: true });
  mkdirSync(join(home, '.docker', 'run'), { recursive: true });
  writeFileSync(join(home, 'bin', 'codex'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(home, 'bin', 'codex'), 0o755);
  const docker = join(home, '.docker', 'run', 'docker.sock');
  // A launcher one level below a directory that holds another process's socket.
  mkdirSync(join(base, 'tools'));
  const launcher = join(base, 'tools', 'launcher');
  writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
  chmodSync(launcher, 0o755);
  mkdirSync(join(base, 'outside'));
  const sibling = join(base, 'outside', 'sibling.sock');
  await listener(t, docker);
  await listener(t, sibling);
  const probe = join(fixture.home, 'socketProbe.mjs');
  copyFileSync(PROBE, probe);
  const env = { PATH: process.env.PATH, HOME: fixture.home, CODEX_HOME: fixture.codexHome };
  const path = process.env.PATH;
  process.env.PATH = `${join(home, 'bin')}${delimiter}${path ?? ''}`;
  let fromHomeCodex: Record<string, string>;
  try {
    fromHomeCodex = await probed(...loopbackOnly(process.execPath, [probe, docker, 'own'], fixture), env);
  } finally {
    process.env.PATH = path;
  }
  const fromLauncher = await probed(...loopbackOnly(launcher, [probe, sibling, 'own'], fixture), env);
  assert.deepEqual({ docker: fromHomeCodex[docker] === 'connected', sibling: fromLauncher[sibling] === 'connected', own: [fromHomeCodex.own, fromLauncher.own] },
    { docker: false, sibling: false, own: ['connected', 'connected'] });
});

test('a launch refuses to run when an install it would bind read-only holds a socket it did not make', { skip: ordinaryLinux ? false : 'the ordinary Linux suite only' }, async (t) => {
  const fixture = await installedCodexHome('codex-layouts-socket-');
  t.after(() => fixture.dispose());
  const install = realpathSync(mkdtempSync(join(tmpdir(), 'codex-socket-install-')));
  t.after(() => rmSync(install, { recursive: true, force: true }));
  mkdirSync(join(install, 'bin'));
  writeFileSync(join(install, 'bin', 'codex'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(install, 'bin', 'codex'), 0o755);
  writeFileSync(join(install, 'package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex' } }));
  await listener(t, join(install, 'relay.sock'));
  const path = process.env.PATH;
  process.env.PATH = `${join(install, 'bin')}${delimiter}${path ?? ''}`;
  try {
    assert.throws(() => loopbackOnly(process.execPath, [], fixture), /holds a socket the launch did not make/u);
  } finally {
    process.env.PATH = path;
  }
});
