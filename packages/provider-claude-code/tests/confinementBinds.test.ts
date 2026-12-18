// ------------------------------------------------------------------------------------------------
//                confinementBinds.test.ts - What a Linux launch binds, and the PATH it runs with (checklist 12)
// ------------------------------------------------------------------------------------------------
// The launcher binds the system's own trees, never /run, /var/run, the host's /tmp or /dev/shm; a binary's package directory only when
// that package's manifest names the binary (else the file alone); and the launch's PATH lists only the bound installs and the system's
// directories. Each launch has a network namespace of its own, and a listener it names is bound into its directory as a unix socket. The
// trees every launch binds read-only are walked for sockets strictly (systemSockets.ts): a mount table that cannot be read or is malformed,
// a change to the mounts in them while they are walked, a failure the walk cannot account for, a tree gone, or a directory it can search
// but not list refuses the launch, and each socket a walk finds refuses each later launch binding its tree until a lookup shows it gone.

import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { claudeCodeConfinable, claudeCodeLaunchDirectory, confined } from './support/confinement.js';
import { cleanUp, closeListener, ownConnections, removeAfterClose, spawnOwned, type OwnedLaunch } from './support/ownedLaunch.js';
import { rememberedSocket, sharedSocket, type Find } from './support/systemSockets.js';

const SYSTEM = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
const SYSTEM_PATH = [...SYSTEM, '/usr/local/bin', '/usr/bin', '/usr/sbin'];

// For this launch there are no relays or extra readable trees. Node can itself be a scratch
// executable under /var/tmp. Only its real file, read-only at the same path, belongs here.
function bound(args: readonly string[], install: string, workspace: string, own: string): string[] {
  const required = new Map([[install, '--ro-bind'], [realpathSync(process.execPath), '--ro-bind'], [workspace, '--bind'], [own, '--bind']]);
  const paths: string[] = [];
  for (const [index, flag] of args.entries()) {
    if (flag !== '--ro-bind' && flag !== '--bind') continue;
    const source = args[index + 1]!;
    assert.equal(args[index + 2], source, 'a bind cannot redirect its source');
    assert.equal(flag, SYSTEM.includes(source) ? '--ro-bind' : required.get(source), `unexpected bind of ${source}`);
    required.delete(source);
    paths.push(source);
  }
  assert.deepEqual([...required.keys()], [], 'missing launch binds');
  return paths;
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
    const binds = bound(args, install, workspace, own);
    assert.ok(binds.includes(install), `${binary}: its install is bound as ${install}`);
    if (binary === unnamed) assert.ok(!binds.includes(join(root, 'unnamed')), 'a manifest that does not name the binary binds the file alone');
    const node = realpathSync(process.execPath);
    const slot = args.indexOf(node);
    for (const replacement of [
      [], ['--bind', node, node], ['--ro-bind', node, join(root, 'alias')], ['--ro-bind', dirname(node), dirname(node)],
      ['--ro-bind', node, node, '--ro-bind', node, node], ['--ro-bind', node, node, '--ro-bind', root, root],
    ]) {
      const changed = [...args];
      changed.splice(slot - 1, 3, ...replacement);
      assert.throws(() => bound(changed, install, workspace, own), assert.AssertionError);
    }
    // The guest's /tmp and /var/tmp are private, mounted before every bind but the system's, so none of its own trees is hidden under them.
    const masks = ['/tmp', '/var/tmp'].map((tree) => args.findIndex((arg, index) => arg === '--tmpfs' && args[index + 1] === tree));
    const firstBind = args.findIndex((arg, index) => (arg === '--ro-bind' || arg === '--bind') && !SYSTEM.includes(args[index + 1]!));
    assert.ok(masks.every((index) => index >= 0 && index < firstBind), 'the guest\'s /tmp and /var/tmp are its own, mounted before what it binds');
    const path = args.find((arg) => arg.startsWith('PATH='))?.slice('PATH='.length).split(':') ?? [];
    assert.ok(path.length > 0, 'the launch runs with its own PATH');
    for (const entry of path) {
      assert.ok(SYSTEM_PATH.includes(entry) || binds.some((tree) => entry === tree || tree.startsWith(`${entry}/`)), `PATH entry ${entry} is bound or the system's`);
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

test('a mount table that cannot be read, lists no mount or no root mount, or holds a malformed record refuses a launch before the system\'s trees are walked', () => {
  const refusal = (reason: string) => ({ message: `Could not read the mount table (/proc/self/mountinfo: ${reason}): the launch is refused.` });
  assert.throws(() => sharedSocket(['/usr'], 60_000, () => { throw new Error('EIO: i/o error, read'); }), refusal('EIO: i/o error, read'));
  assert.throws(() => sharedSocket(['/usr'], 60_000, () => ''), refusal('no mount'));
  assert.throws(() => sharedSocket(['/usr'], 60_000, () => '36 1 0:5 / /mnt rw - tmpfs none rw\n'), refusal('no root mount'));
  // A truncated record, a separator with no fields after it, an ordinary root that is no path, and a namespace root on no namespace mount.
  for (const record of ['36 22 98:0 /mnt', '40 1 8:1 /run/docker.sock /usr/src/docker.sock rw x y z -', '40 1 8:1 garbage /usr/src/docker.soc rw - ext4 /dev/sda rw',
    '41 1 0:4 net:[4026532767] /run/netns/r41 rw - ext4 /dev/sda rw']) {
    assert.throws(() => sharedSocket(['/usr'], 60_000, () => `22 1 8:1 / / rw - ext4 /dev/sda1 rw\n${record}\n`), refusal(`a malformed record: ${record}`));
  }
});

/** A mount table of this process's mounts and `records`. */
const table = (records = '') => `${readFileSync('/proc/self/mountinfo', 'utf8')}${records}`;
/** A directory of the run's, removed after the test, with its subdirectories made searchable again first. */
function treeOf(t: TestContext, prefix: string, ...locked: readonly [string, number][]): string {
  const tree = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  for (const [name, mode] of locked) mkdirSync(join(tree, name), { mode });
  t.after(() => {
    for (const [name] of locked) chmodSync(join(tree, name), 0o700);
    rmSync(tree, { recursive: true, force: true });
  });
  return tree;
}

test('a walk of the system\'s trees refuses a failure it cannot account for, a tree gone or a directory it can search but not list, and passes one it cannot search', (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const tree = treeOf(t, 'agen-ai-system-tree-', ['locked', 0o000]);
  const unlisted = treeOf(t, 'agen-ai-system-unlisted-', ['searchable', 0o100]);
  assert.equal(sharedSocket([tree], 60_000, table), undefined, 'a directory this user cannot search');
  assert.equal(sharedSocket([tree], 60_000, () => table('4026 25 0:4 net:[4026532767] /run/netns/r41 rw shared:5 - nsfs nsfs rw\n')), undefined,
    'a namespace mount, whose root is no path');
  assert.throws(() => sharedSocket([tree, `${tree}-gone`], 60_000, table),
    { message: `Could not look for unix sockets under ${tree}, ${tree}-gone (/usr/bin/find: '${tree}-gone': No such file or directory): the launch is refused.` },
    'a tree selected for binding that is gone');
  // A socket at a known name in a directory this user can search but not list is reachable, and the walk cannot see whether one is there.
  assert.throws(() => sharedSocket([unlisted], 60_000, table),
    { message: `A directory in a tree bound for the launch can be searched but not listed (${join(unlisted, 'searchable')}): the launch is refused.` });
  // A mount point the table lists that a lookup does not find: the walk cannot account for it, so the launch is refused.
  const missing = join(tree, 'mounted');
  assert.throws(() => sharedSocket([tree], 60_000, () => table(`9999 1 0:0 / ${missing} rw - tmpfs none rw\n`)),
    { message: `Could not look for unix sockets under ${missing} (/usr/bin/find: '${missing}': No such file or directory): the launch is refused.` });
});

test('a walk that fails after one found a socket refuses the launch: a denied lookup, a tree reported gone, an I/O error', async (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const tree = treeOf(t, 'agen-ai-system-repeat-');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(join(tree, 'relay'), resolve));
  t.after(() => server.close());
  const failing = (stderr: string): Find => () => ({ status: 1, signal: null, stdout: '', stderr, output: [], pid: 0 });
  for (const [fault, stderr] of [['a denied lookup of a directory this user can search', `/usr/bin/find: '${tree}': Permission denied`],
    ['a tree reported gone', `/usr/bin/find: '${tree}': No such file or directory`], ['an I/O error', `/usr/bin/find: '${tree}/relay': Input/output error`],
    ['an I/O error whose path reads as a loop', `/usr/bin/find: '${tree}/x: File system loop detected; x': Input/output error`]] as const) {
    assert.equal(sharedSocket([tree], 60_000, table), join(tree, 'relay'), `before ${fault}: the walk finds the socket`);
    assert.throws(() => sharedSocket([tree], 60_000, table, failing(stderr)),
      { message: `Could not look for unix sockets under ${tree} (${stderr}): the launch is refused.` }, fault);
  }
});

test('a walk goes on past a directory it can search but not list and past a socket, and remembers each socket it finds', async (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const trees = [treeOf(t, 'agen-ai-shared-unlisted-', ['searchable', 0o100]), treeOf(t, 'agen-ai-shared-first-'), treeOf(t, 'agen-ai-shared-second-')];
  const [first, second] = [join(trees[1]!, 'relay'), join(trees[2]!, 'relay')];
  const servers = [createServer(), createServer()];
  t.after(() => servers.forEach((server) => server.close()));
  await Promise.all([first, second].map((path, index) => new Promise<void>((resolve) => servers[index]!.listen(path, resolve))));
  assert.equal(sharedSocket(trees, 60_000, table), first, 'the first socket refuses the launch, past the directory');
  assert.equal(rememberedSocket([trees[2]!]), second, 'the walk went on to the next tree\'s socket');
});

test('a change to the mounts in the system\'s trees while they are walked refuses a launch, and one elsewhere does not', (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const tree = treeOf(t, 'agen-ai-system-mounts-');
  const readings = (first: string, second: string) => {
    let reads = 0;
    return () => table(reads++ ? second : first);
  };
  const at = (id: number, point: string) => `${id} 1 0:0 / ${point} rw - tmpfs none rw\n`;
  const changed = (point: string) => ({ message: `The mounts in the trees bound for the launch changed while they were walked (${point}): the launch is refused.` });
  assert.throws(() => sharedSocket([tree], 60_000, readings('', at(9001, tree))), changed(tree), 'a mount made at a tree');
  assert.throws(() => sharedSocket([tree], 60_000, readings(at(9002, '/opt/r41'), at(9002, join(tree, 'moved')))), changed(join(tree, 'moved')),
    'a mount moved into a tree');
  assert.throws(() => sharedSocket([tree], 60_000, readings(at(9003, join(tree, 'gone')), '')), changed(join(tree, 'gone')), 'a mount removed from a tree');
  assert.throws(() => sharedSocket([tree], 60_000, readings(at(9006, join(tree, 'a')), at(9006, join(tree, 'b')))), changed(`${join(tree, 'a')}, ${join(tree, 'b')}`),
    'a mount moved within a tree');
  assert.equal(sharedSocket([tree], 60_000, readings(at(9004, '/opt/r41'), at(9005, '/opt/r41'))), undefined, 'a change elsewhere');
});

test('a socket found in a tree a Linux launch binds refuses each later launch until a lookup shows it gone', async (t) => {
  if (process.platform !== 'linux' || !claudeCodeConfinable()) return t.skip('bubblewrap confines launches on Linux only');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-binds-')));
  const binary = packaged(root, 'named', ['claude']);
  const relay = join(root, 'named', 'sub', 'relay');
  mkdirSync(dirname(relay));
  const server = createServer();
  t.after(() => {
    chmodSync(dirname(relay), 0o700);
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.listen(relay, resolve));
  const prepared = () => {
    try {
      confined(binary, [], claudeCodeLaunchDirectory());
      return 'prepared';
    } catch (error) {
      return (error as Error).message;
    }
  };
  const refused = `A tree bound for the launch holds a unix socket it did not create (${relay}): the launch is refused.`;
  assert.equal(prepared(), refused, 'the walk of the binary\'s install finds the socket');
  // Its directory made unsearchable, the walk passes it; the socket is not shown gone, so the launch is still refused.
  chmodSync(dirname(relay), 0o000);
  assert.equal(prepared(), refused, 'the socket is not shown gone');
  chmodSync(dirname(relay), 0o700);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(prepared(), 'prepared', 'the socket is gone');
});
