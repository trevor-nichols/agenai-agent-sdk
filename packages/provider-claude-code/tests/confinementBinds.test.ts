// ------------------------------------------------------------------------------------------------
//                confinementBinds.test.ts - What a Linux launch binds, and the PATH it runs with (checklist 12)
// ------------------------------------------------------------------------------------------------
// The launcher binds the system's own trees, never /run, /var/run, the host's /tmp or /dev/shm; a binary's package directory only when
// that package's manifest names the binary (else the file alone); and the launch's PATH lists only the bound installs and the system's
// directories. Each launch has a network namespace of its own, and a listener it names is bound into its directory as a unix socket.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { claudeCodeConfinable, claudeCodeLaunchDirectory, confined } from './support/confinement.js';
import { cleanUp, closeListener, ownConnections, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';

const SYSTEM = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/usr/local/bin', '/usr/bin', '/usr/sbin'];

function bound(args: readonly string[]): string[] {
  return args.flatMap((arg, index) => (arg === '--ro-bind' || arg === '--bind' ? [args[index + 1]!] : []));
}

function packaged(root: string, name: string, files: readonly string[]): string {
  const directory = join(root, name);
  mkdirSync(directory);
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk-linux-x64', files }));
  writeFileSync(join(directory, 'claude'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(directory, 'claude'), 0o755);
  return join(directory, 'claude');
}

test('a Linux launch binds no host runtime tree, a package only when its manifest names the binary, and a PATH of what it binds', (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-binds-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const named = packaged(root, 'named', ['claude', 'README.md']);
  const unnamed = packaged(root, 'unnamed', ['README.md']);
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const place = { workspace, env: { HOME: workspace, PATH: `${join(root, 'unbound-bin')}:/usr/bin` } };
  for (const [binary, install] of [[named, join(root, 'named')], [unnamed, unnamed]] as const) {
    const own = claudeCodeLaunchDirectory();
    t.after(() => rmSync(own, { recursive: true, force: true }));
    const [, args] = confined(binary, [], own, place);
    const binds = bound(args);
    assert.ok(binds.includes(install), `${binary}: its install is bound as ${install}`);
    if (binary === unnamed) assert.ok(!binds.includes(join(root, 'unnamed')), 'a manifest that does not name the binary binds the file alone');
    // The run's temporary root may lie under /tmp: the launch's own directory, its workspace and the binary's install are bound there, and
    // nothing else of these trees, neither the tree itself, a sibling nor an ancestor of one of them.
    const owned = [install, workspace, own];
    assert.ok(owned.every((path) => binds.includes(path)), 'the launch\'s own trees are bound');
    for (const runtime of ['/run', '/var/run', '/var', '/tmp', '/dev/shm', '/home']) {
      const under = binds.filter((path) => path === runtime || path.startsWith(`${runtime}/`));
      assert.deepEqual(under.filter((path) => !owned.includes(path)), [], `nothing of ${runtime} is bound but the launch's own trees`);
    }
    // The guest's /tmp and /var/tmp are private, mounted before every bind but the system's, so none of its own trees is hidden under them.
    const masks = ['/tmp', '/var/tmp'].map((tree) => args.findIndex((arg, index) => arg === '--tmpfs' && args[index + 1] === tree));
    const firstBind = args.findIndex((arg, index) => (arg === '--ro-bind' || arg === '--bind') && !SYSTEM.includes(args[index + 1]!));
    assert.ok(masks.every((index) => index >= 0 && index < firstBind), 'the guest\'s /tmp and /var/tmp are its own, mounted before what it binds');
    const path = args.find((arg) => arg.startsWith('PATH='))?.slice('PATH='.length).split(':') ?? [];
    assert.ok(path.length > 0, 'the launch runs with its own PATH');
    for (const entry of path) {
      assert.ok(SYSTEM.includes(entry) || binds.some((tree) => entry === tree || tree.startsWith(`${entry}/`)), `PATH entry ${entry} is bound or the system's`);
    }
    assert.ok(args.includes('--unshare-net'), 'a network namespace of its own, which holds only its loopback');
  }
});

test('a Linux launch reaches a listener it names only through a unix socket bound into its own directory, relayed before its command', (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-binds-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binary = packaged(root, 'named', ['claude']);
  const [, args] = confined(binary, [], undefined, { reach: [9] });
  const launch = args.find((arg) => arg.startsWith('TMPDIR='))!.slice('TMPDIR='.length);
  const reached = args.flatMap((arg, index) => (arg === '--ro-bind' && args[index + 2]!.startsWith(`${launch}/`) ? [[args[index + 1]!, args[index + 2]!]] : []));
  assert.deepEqual(reached.map(([, inside]) => inside), [`${launch}/reach-9`], 'one socket per port, in the launch\'s own directory');
  assert.ok(statSync(reached[0]![0]).isSocket(), 'served by this process');
  assert.ok(args.includes('--unshare-net'));
  assert.ok(args.indexOf('-e') < args.lastIndexOf(binary), 'the relay starts the command');
});

/** The processes of process group `group`, read from /proc: each one's pid and command line. */
function members(group: number): { pid: number; args: string }[] {
  return readdirSync('/proc').filter((entry) => /^\d+$/u.test(entry)).flatMap((entry) => {
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== group) return [];
      return [{ pid: Number(entry), args: readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').join(' ') }];
    } catch {
      return [];
    }
  });
}

test('a relayed Linux launch keeps its command in the group the provider signals: SIGTERM reaches it, the relay holds none of its stdio, and nothing outlives it', {
  timeout: 30_000 }, async (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-binds-')));
  const listener = ownConnections(createServer((socket) => socket.end()));
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const running: { launch?: OwnedLaunch; own?: string } = {};
  // The launch is ended and its output closed before the trees it writes to are removed, when an assertion fails too.
  t.after(() => cleanUp(() => running.launch?.kill('SIGKILL'), () => running.launch?.ended(), () => closeListener(listener),
    () => removeAfterClose([running.launch], ...(running.own === undefined ? [] : [running.own]), root)));
  const own = running.own = claudeCodeLaunchDirectory();
  const program = join(root, 'program');
  writeFileSync(program, '#!/bin/sh\ntrap \'echo term > "$TMPDIR/seen"; exit 0\' TERM\necho ready\nwhile :; do sleep 0.05; done\n');
  chmodSync(program, 0o755);
  const [command, args] = confined(program, [], own, { reach: [(listener.address() as AddressInfo).port] });
  running.launch = spawnOwned(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const { child } = running.launch;
  const group = child.pid!;
  let stderr = '';
  child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => { if (chunk.toString().includes('ready')) resolve(); });
    child.once('exit', (code, signal) => reject(new Error(`the launch exited (${code ?? signal}) before its command was ready: ${stderr}`)));
  });
  // The relay is Node running its script (bubblewrap's own command line names it too, after its options).
  const relay = members(group).find((member) => member.args.startsWith(`${realpathSync(process.execPath)} -e `));
  assert.ok(relay, 'the relay runs in the launch\'s process group');
  assert.deepEqual([0, 1, 2].map((fd) => readlinkSync(`/proc/${relay.pid}/fd/${fd}`)), ['/dev/null', '/dev/null', '/dev/null'],
    'the relay holds none of the command\'s stdio');
  assert.ok(await running.launch.signalGroup('SIGTERM'), 'the launch still leads its group when the group is signalled');
  for (let waited = 0; waited < 100 && (!existsSync(join(own, 'seen')) || members(group).length > 0); waited += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(existsSync(join(own, 'seen')), 'the group\'s SIGTERM reached the command inside the namespace');
  assert.deepEqual(members(group), [], 'nothing of the launch outlives it');
});
