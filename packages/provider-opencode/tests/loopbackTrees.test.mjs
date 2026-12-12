// ------------------------------------------------------------------------------------------------
//                loopbackTrees.test.mjs - The loopback launcher's walk of the trees it binds: whole as it runs, refused on a read it cannot trust, a socket mounted over a file found (item 12)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';
import test, { after } from 'node:test';

import { checkLaunch, MACHINE, walkSystem } from './support/loopbackTrees.mjs';

/** A mount table holding the root mount alone: this machine's file system read without its own mounts (macOS keeps none). */
const ROOT_ONLY = '1 0 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n';

const made = [];
after(() => { for (const path of made) rmSync(path, { recursive: true, force: true }); });
const listen = (path) => new Promise((resolve, reject) => { const server = createServer().once('error', reject); server.listen(path, () => resolve(server)); });

test('the walk reads the trees as they are when it runs: a socket made after the launcher loaded, in a directory empty then, '
  + 'and a root that was a file then and is a directory holding one now', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lbt-'));
  made.push(root);
  const [usr, lib32] = [join(root, 'usr'), join(root, 'lib32')];
  mkdirSync(join(usr, 'lib', 'empty'), { recursive: true });
  writeFileSync(lib32, 'a file where a root may be');
  // What a load-time reading would have seen: nothing in either.
  const host = { ...MACHINE, mountTable: () => ROOT_ONLY };
  assert.deepEqual(walkSystem(host, [usr, lib32], [usr, lib32]).sockets, []);
  rmSync(lib32);
  mkdirSync(lib32);
  const servers = [await listen(join(usr, 'lib', 'empty', 'late.sock')), await listen(join(lib32, 'relay.sock'))];
  try {
    const walk = walkSystem(host, [usr, lib32], [usr, lib32]);
    assert.deepEqual(walk.sockets, [join(usr, 'lib', 'empty', 'late.sock'), join(lib32, 'relay.sock')]);
    assert.deepEqual(walk.walked, [usr, lib32]);
  } finally {
    for (const server of servers) server.close();
  }
});

/**
 * A file system of `dirs` (each directory's entries as its listing types them) where a lookup of a path in `mounted` finds
 * what is mounted there instead, each link leads to its target in `links`, its mount table is `table`, and each `fail`
 * (`<call> <path>`) throws its error once. This user cannot list the directories in `unlisted`, search those in
 * `unsearchable`, or look up the paths in `hidden`; each `hooks` entry runs as that directory is listed (`list <path>`) or
 * that path looked up (`lstat <path>`).
 */
function synthetic({ dirs, mounted = {}, links = {}, table = () => ROOT_ONLY, fail = {}, unlisted = [], unsearchable = [], hidden = [], hooks = {} }) {
  const own = (path) => mounted[path] ?? dirs[dirname(path)]?.[basename(path)] ?? (dirs[path] ? 'dir' : undefined);
  /** `path` with each link in it followed, the one at its last component too where `last`. */
  const resolve = (path, last) => path.split('/').filter(Boolean).reduce((at, part, index, parts) => {
    const next = join(at, part);
    return (index < parts.length - 1 || last) && own(next) === 'link' ? resolve(posix.resolve(at, links[next]), true) : next;
  }, '/');
  const kind = (path) => own(join(resolve(dirname(path), true), basename(path)));
  const typed = (name, entry) => ({ name, isDirectory: () => entry === 'dir', isSocket: () => entry === 'socket', isSymbolicLink: () => entry === 'link',
    isFile: () => entry === 'file' });
  const error = (code, call, path) => Object.assign(new Error(`${code}: ${call} '${path}'`), { code });
  const once = (call, path) => {
    const code = fail[`${call} ${path}`];
    if (code === undefined) return;
    delete fail[`${call} ${path}`];
    throw error(code, call, path);
  };
  const listing = (call, path) => {
    hooks[`list ${path}`]?.();
    once(call, path);
    if (unlisted.includes(path)) throw error('EACCES', call, path);
    const real = resolve(path, true);
    if (!dirs[real]) throw error('ENOENT', call, path);
    return Object.entries(dirs[real]);
  };
  return {
    lstat: (path) => {
      hooks[`lstat ${path}`]?.();
      once('lstat', path);
      if (hidden.includes(path)) throw error('EACCES', 'lstat', path);
      const entry = kind(path);
      if (entry === undefined) throw error('ENOENT', 'lstat', path);
      return typed(basename(path), entry);
    },
    list: (path) => listing('list', path).map(([name, entry]) => typed(name, entry)),
    names: (path) => listing('names', path).map(([name]) => name),
    readlink: (path) => { once('readlink', path); return links[path]; },
    realpath: (path) => {
      const real = resolve(path, true);
      if (own(real) === undefined) throw error('ENOENT', 'realpath', path);
      return real;
    },
    search: (path) => {
      if (own(resolve(path, true)) !== 'dir') throw error('ENOENT', 'access', path);
      if (unsearchable.includes(path)) throw error('EACCES', 'access', path);
    },
    mountTable: () => { once('table', 'mountinfo'); return table(); },
  };
}
/** `/usr/src/docker.sock`, a placeholder file its directory lists, with a socket bound over it, as a container's are. */
const PLACEHOLDER = { dirs: { '/usr': { src: 'dir' }, '/usr/src': { 'docker.sock': 'file' } }, mounted: { '/usr/src/docker.sock': 'socket' } };
const MOUNTED = `${ROOT_ONLY}40 1 8:1 /run/docker.sock /usr/src/docker.sock rw - ext4 /dev/sda1 rw\n`;
/** Docker's network namespace, as Linux records an `nsfs` mount: its root is the namespace, not a path. */
const NAMESPACE = '44 1 0:4 net:[4026532767] /run/docker/netns/default rw shared:12 - nsfs nsfs rw\n';
const walkOf = (host, paths = ['/usr']) => walkSystem(host, paths, paths);

test('a read that fails once, other than for an absent root, refuses the walk, naming the path and its error; the next walk, '
  + 'the failure gone, finds what it hid', () => {
  for (const [call, path] of [['lstat', '/usr/src/docker.sock'], ['lstat', '/usr'], ['table', 'mountinfo']]) {
    const host = synthetic({ ...PLACEHOLDER, table: () => MOUNTED, fail: { [`${call} ${path}`]: 'EIO' } });
    assert.throws(() => walkOf(host), new RegExp(`EIO: (${call}|lstat) '${path}'`, 'u'), `${call} ${path}`);
    assert.deepEqual(walkOf(host).sockets, ['/usr/src/docker.sock'], `${call} ${path}, again`);
  }
  // Both listings of a directory fail: its socket is not taken as absent.
  const relay = synthetic({ dirs: { '/usr': { src: 'dir' }, '/usr/src': { 'relay.sock': 'socket' } }, fail: { 'list /usr/src': 'EIO', 'names /usr/src': 'EIO' } });
  assert.throws(() => walkOf(relay), /\/usr\/src: EIO: names '\/usr\/src'/u);
  assert.deepEqual(walkOf(relay).sockets, ['/usr/src/relay.sock']);
  // A link at a root whose target cannot be read.
  const linked = synthetic({ dirs: { '/lib': { 'agent.sock': 'socket' } }, links: { '/bin': 'usr/bin' }, mounted: { '/bin': 'link' }, fail: { 'readlink /bin': 'EIO' } });
  assert.throws(() => walkOf(linked, ['/bin', '/lib']), /\/bin: EIO: readlink '\/bin'/u);
  assert.deepEqual(walkOf(linked, ['/bin', '/lib']), { view: { '/bin': { kind: 'link', link: 'usr/bin' }, '/lib': { kind: 'directory' } },
    walked: ['/lib'], sockets: ['/lib/agent.sock'] });
});

test('an absent root, a directory this user can neither list nor search (Ubuntu\'s /etc/ssl/private) and an entry gone since its '
  + 'listing are no failure, as at the base', () => {
  const host = synthetic({ dirs: { '/etc': { ssl: 'dir', 'docker.sock': 'file' }, '/etc/ssl': { private: 'dir' }, '/etc/ssl/private': { 'agent.sock': 'socket' } },
    table: () => `${ROOT_ONLY}40 1 8:1 /x /etc/docker.sock rw - ext4 /dev/sda1 rw\n`, unlisted: ['/etc/ssl/private'], unsearchable: ['/etc/ssl/private'],
    fail: { 'lstat /etc/docker.sock': 'ENOENT' } });
  assert.deepEqual(walkOf(host, ['/etc', '/lib32']), { view: { '/etc': { kind: 'directory' }, '/lib32': { kind: 'absent' } }, walked: ['/etc'], sockets: [] });
});

test('a directory this user cannot list but can search refuses the walk, naming it, as a socket in it is reachable by its name; '
  + 'so does an entry whose lookup is denied in a directory it can search; neither refuses where the directory cannot be searched', () => {
  const dirs = { '/usr': { lib: 'dir', share: 'dir' }, '/usr/lib': { hidden: 'dir' }, '/usr/lib/hidden': { 'relay.sock': 'socket' },
    '/usr/share': { 'agent.sock': 'socket' } };
  assert.throws(() => walkOf(synthetic({ dirs, unlisted: ['/usr/lib/hidden'] })), { message: '/usr/lib/hidden: EACCES: names \'/usr/lib/hidden\', '
    + 'though /usr/lib/hidden can be searched, so a socket in it could be reached by its name' });
  assert.deepEqual(walkOf(synthetic({ dirs, unlisted: ['/usr/lib/hidden'], unsearchable: ['/usr/lib/hidden'] })).sockets, ['/usr/share/agent.sock']);
  // `/usr/share` is listed by name (its typed listing failed), and the lookup of its one entry is denied.
  assert.throws(() => walkOf(synthetic({ dirs, fail: { 'list /usr/share': 'EIO' }, hidden: ['/usr/share/agent.sock'] })), { message: '/usr/share/agent.sock: '
    + 'EACCES: lstat \'/usr/share/agent.sock\', though /usr/share can be searched, so a socket in it could be reached by its name' });
  assert.deepEqual(walkOf(synthetic({ dirs, fail: { 'list /usr/share': 'EIO' }, hidden: ['/usr/share/agent.sock'], unsearchable: ['/usr/share'] })).sockets,
    ['/usr/lib/hidden/relay.sock']);
});

test('a mount that comes, goes or is replaced at or under a tree while the walk reads it (a socket over a placeholder the walk then '
  + 'lists as a file) refuses the walk; the next walk finds the socket; a mount elsewhere changes nothing', () => {
  const [state, mounted] = [{ table: ROOT_ONLY }, {}];
  const late = synthetic({ dirs: PLACEHOLDER.dirs, mounted, table: () => state.table,
    hooks: { 'list /usr': () => { mounted['/usr/src/docker.sock'] = 'socket'; state.table = MOUNTED; } } });
  assert.throws(() => walkOf(late), { message: 'the mount at /usr/src/docker.sock changed while the walk read it' });
  assert.deepEqual(walkOf(late).sockets, ['/usr/src/docker.sock']);
  const replaced = { table: MOUNTED };
  const swapped = synthetic({ ...PLACEHOLDER, table: () => replaced.table, hooks: { 'list /usr': () => { replaced.table = MOUNTED.replace('\n40 ', '\n41 '); } } });
  assert.throws(() => walkOf(swapped), { message: 'the mount at /usr/src/docker.sock changed while the walk read it' });
  const churn = { table: MOUNTED };
  const elsewhere = synthetic({ ...PLACEHOLDER, table: () => churn.table, hooks: { 'list /usr': () => {
    churn.table = `${MOUNTED}${NAMESPACE}51 1 0:6 / /tmp/lb-scene rw - tmpfs tmpfs rw\n52 1 0:7 / /usrlocal rw - tmpfs tmpfs rw\n`;
  } } });
  assert.deepEqual(walkOf(elsewhere).sockets, ['/usr/src/docker.sock']);
});

/** `/usr/src`, listing `aaa`, a directory the walk descends into, before `zz-relay`, a file. */
const siblings = () => ({ '/usr': { src: 'dir' }, '/usr/src': { aaa: 'dir', 'zz-relay': 'file' }, '/usr/src/aaa': {} });
const toSocket = (dirs) => { dirs['/usr/src']['zz-relay'] = 'socket'; };
const toDirectory = (dirs) => { dirs['/usr/src']['zz-relay'] = 'dir'; dirs['/usr/src/zz-relay'] = { 'live.sock': 'socket' }; };

test('an entry the walk reaches after descending into an earlier one, replaced meanwhile by a socket or a directory holding one, '
  + 'refuses the walk, as the base refused when it looked the entry up; the next walk names the socket. Without a typed listing, '
  + 'each entry is looked up as the walk reaches it, and the socket is named at once', () => {
  assert.deepEqual(walkOf(synthetic({ dirs: siblings() })).sockets, []);
  for (const [change, now, socket] of [[toSocket, 'a socket', '/usr/src/zz-relay'], [toDirectory, 'a directory', '/usr/src/zz-relay/live.sock']]) {
    const dirs = siblings();
    const host = synthetic({ dirs, hooks: { 'list /usr/src/aaa': () => change(dirs) } });
    assert.throws(() => walkOf(host),
      { message: `/usr/src/zz-relay is ${now} now, but was a file when /usr/src was listed, before the walk read the entries ahead of it` });
    assert.deepEqual(walkOf(host).sockets, [socket]);
    const plain = siblings();
    const named = synthetic({ dirs: plain, fail: { 'list /usr/src': 'EIO' }, hooks: { 'list /usr/src/aaa': () => change(plain) } });
    assert.deepEqual(walkOf(named).sockets, [socket]);
  }
  // A mount point is looked up as the walk reaches it, too.
  const over = { '/usr/src/zz-relay': 'file' };
  const table = () => `${ROOT_ONLY}40 1 8:1 /run/relay.sock /usr/src/zz-relay rw - ext4 /dev/sda1 rw\n`;
  const host = synthetic({ dirs: siblings(), mounted: over, table, hooks: { 'list /usr/src/aaa': () => { over['/usr/src/zz-relay'] = 'socket'; } } });
  assert.deepEqual(walkOf(host).sockets, ['/usr/src/zz-relay']);
});

test('a directory the walk descended in is listed again before the walk leaves it, and one that cannot be refuses the walk; a '
  + 'directory it never descended in is listed once; an entry reached before the descent is not taken again, as at the base', () => {
  const dirs = siblings();
  const fail = {};
  assert.throws(() => walkOf(synthetic({ dirs, fail, hooks: { 'list /usr/src/aaa': () => { fail['list /usr/src'] = 'EIO'; } } })),
    { message: '/usr/src could not be listed again after the walk read the entries before some of its own (EIO: list \'/usr/src\')' });
  const listings = { '/usr/src': 0, '/usr/lib': 0 };
  const counted = { ...siblings(), '/usr': { src: 'dir', lib: 'dir' }, '/usr/lib': { 'libc.so': 'file', 'libm.so': 'file' } };
  assert.deepEqual(walkOf(synthetic({ dirs: counted, hooks: { 'list /usr/src': () => { listings['/usr/src'] += 1; }, 'list /usr/lib': () => { listings['/usr/lib'] += 1; } } })).sockets, []);
  assert.deepEqual(listings, { '/usr/src': 2, '/usr/lib': 1 });
  const early = { '/usr': { src: 'dir' }, '/usr/src': { 'aa-first': 'file', bbb: 'dir' }, '/usr/src/bbb': {} };
  assert.deepEqual(walkOf(synthetic({ dirs: early, hooks: { 'list /usr/src/bbb': () => { early['/usr/src']['aa-first'] = 'socket'; } } })).sockets, []);
});

test('so does an entry reached after the walk looked up an earlier one, a file mounted over a file, though it did not descend: '
  + 'the base looked each up in turn. A directory listed after the entry changes nothing; the next walk names the socket', () => {
  const table = () => `${ROOT_ONLY}40 1 8:1 /run/notes /usr/src/aaa rw - ext4 /dev/sda1 rw\n`;
  const mountedFirst = (after) => ({ '/usr': { src: 'dir' }, '/usr/src': { aaa: 'file', 'zz-relay': 'file', ...after }, '/usr/src/zzz': {} });
  assert.deepEqual(walkOf(synthetic({ dirs: mountedFirst({}), mounted: { '/usr/src/aaa': 'file' }, table })).sockets, []);
  for (const [change, now, socket] of [[toSocket, 'a socket', '/usr/src/zz-relay'], [toDirectory, 'a directory', '/usr/src/zz-relay/live.sock']]) {
    for (const after of [{}, { zzz: 'dir' }]) {
      const dirs = mountedFirst(after);
      const host = synthetic({ dirs, mounted: { '/usr/src/aaa': 'file' }, table, hooks: { 'lstat /usr/src/aaa': () => change(dirs) } });
      assert.throws(() => walkOf(host),
        { message: `/usr/src/zz-relay is ${now} now, but was a file when /usr/src was listed, before the walk read the entries ahead of it` });
      assert.deepEqual(walkOf(host).sockets, [socket]);
    }
    const plain = mountedFirst({});
    const named = synthetic({ dirs: plain, mounted: { '/usr/src/aaa': 'file' }, table, fail: { 'list /usr/src': 'EIO' },
      hooks: { 'lstat /usr/src/aaa': () => change(plain) } });
    assert.deepEqual(walkOf(named).sockets, [socket]);
  }
  // The mounted entry gone by its lookup: the lookup was made all the same.
  const gone = mountedFirst({});
  const missing = synthetic({ dirs: gone, mounted: { '/usr/src/aaa': 'file' }, table, fail: { 'lstat /usr/src/aaa': 'ENOENT' },
    hooks: { 'lstat /usr/src/aaa': () => toSocket(gone) } });
  assert.throws(() => walkOf(missing),
    { message: '/usr/src/zz-relay is a socket now, but was a file when /usr/src was listed, before the walk read the entries ahead of it' });
});

/** Trees beside a scene reached through `/mnt/volume/slot`, and `/opt/target/scene`, where a socket is mounted over a file. */
const redirectable = () => {
  const scene = {
    dirs: { '/tmp/first': { 'notes.txt': 'file' }, '/tmp/last': {}, '/mnt/volume': { slot: 'dir' }, '/mnt/volume/slot': { scene: 'dir' },
      '/mnt/volume/slot/scene': { 'notes.txt': 'file' }, '/opt/target': { scene: 'dir' }, '/opt/target/scene': { 'relay.sock': 'file' },
      '/opt/plain': { scene: 'dir' }, '/opt/plain/scene': { 'notes.txt': 'file' } },
    links: {}, mounted: { '/opt/target/scene/relay.sock': 'socket' },
    mounts: `${ROOT_ONLY}40 1 8:1 /run/relay.sock /opt/target/scene/relay.sock rw - ext4 /dev/sda1 rw\n`,
  };
  return Object.assign(scene, { table: () => scene.mounts });
};
const SCENE = '/mnt/volume/slot/scene';

test('a launch\'s own check looks each entry of its trees up, as the base did, and reads no mount table: a socket mounted over a file '
  + 'is found, mounted before the check or as it lists that directory', () => {
  const noTable = () => { throw new Error('no mount table is read'); };
  const mounted = { '/tmp/scene/docker.sock': 'socket' };
  assert.deepEqual(checkLaunch(synthetic({ dirs: { '/tmp/scene': { 'docker.sock': 'file' } }, mounted, table: noTable }), ['/tmp/scene'], []),
    { view: {}, sockets: ['/tmp/scene/docker.sock'] });
  const later = {};
  const host = synthetic({ dirs: { '/tmp/scene': { 'docker.sock': 'file' } }, mounted: later, table: noTable,
    hooks: { 'list /tmp/scene': () => { later['/tmp/scene/docker.sock'] = 'socket'; } } });
  assert.deepEqual(checkLaunch(host, ['/tmp/scene'], []), { view: {}, sockets: ['/tmp/scene/docker.sock'] });
});

test('a change above a launch\'s own tree that leads it to a socket mounted over a file, made as an earlier tree is read, is refused by '
  + 'that socket\'s name, as at the base: a mount that brings a link in, and a rename that puts one in place of a directory', () => {
  const scene = redirectable();
  const change = { 'list /tmp/first': () => {} };
  const host = synthetic({ ...scene, hooks: change });
  // The scene as the launch resolved it, and the resolved target given at the start.
  assert.deepEqual(checkLaunch(host, ['/tmp/first', SCENE], []), { view: {}, sockets: [] });
  assert.deepEqual(checkLaunch(host, ['/tmp/first', '/opt/target/scene'], []), { view: {}, sockets: ['/opt/target/scene/relay.sock'] });
  // A directory mounted at /mnt/volume holding slot -> /opt/target, its record in the table.
  change['list /tmp/first'] = () => {
    scene.dirs['/mnt/volume'] = { slot: 'link' };
    scene.links['/mnt/volume/slot'] = '/opt/target';
    scene.mounts += '41 1 0:9 / /mnt/volume rw - tmpfs tmpfs rw\n';
  };
  assert.deepEqual(checkLaunch(host, ['/tmp/first', SCENE], []), { view: {}, sockets: [`${SCENE}/relay.sock`] });
  // The same link renamed over the directory, the table unchanged.
  const renamed = redirectable();
  const by = synthetic({ ...renamed, hooks: { 'list /tmp/first': () => {
    renamed.dirs['/mnt/volume'].slot = 'link';
    renamed.links['/mnt/volume/slot'] = '/opt/target';
  } } });
  assert.deepEqual(checkLaunch(by, ['/tmp/first', SCENE], []), { view: {}, sockets: [`${SCENE}/relay.sock`] });
});

test('where no socket refuses it, a launch\'s own tree that does not resolve to itself when the check reaches it, or when it ends, '
  + 'refuses the launch, naming where it leads: bwrap binds that, and the base never followed a link at a root', () => {
  // A root made a link to a socket: the base's lookup of the root saw a link and walked nothing.
  const root = redirectable();
  root.mounted['/tmp/scene'] = 'link';
  root.links['/tmp/scene'] = '/opt/target/scene';
  assert.throws(() => checkLaunch(synthetic(root), ['/tmp/scene'], []),
    { message: '/tmp/scene resolves to /opt/target/scene, not to itself as when the launch resolved it' });
  // An ancestor made a link to a scene with no socket, before the check reaches the tree, or after.
  const toPlain = (scene) => () => { scene.dirs['/mnt/volume'].slot = 'link'; scene.links['/mnt/volume/slot'] = '/opt/plain'; };
  const before = redirectable();
  assert.throws(() => checkLaunch(synthetic({ ...before, hooks: { 'list /tmp/first': toPlain(before) } }), ['/tmp/first', SCENE], []),
    { message: `${SCENE} resolves to /opt/plain/scene, not to itself as when the launch resolved it` });
  const after = redirectable();
  assert.throws(() => checkLaunch(synthetic({ ...after, hooks: { 'list /tmp/last': toPlain(after) } }), [SCENE, '/tmp/last'], []),
    { message: `${SCENE} resolves to /opt/plain/scene, not to itself as when the launch resolved it` });
  // Made a link as the check reaches it, and back by its end: the walk read /opt/plain/scene, not what bwrap binds.
  const back = redirectable();
  const hooks = { 'list /tmp/first': toPlain(back), 'list /tmp/last': () => { back.dirs['/mnt/volume'].slot = 'dir'; } };
  assert.throws(() => checkLaunch(synthetic({ ...back, hooks }), ['/tmp/first', SCENE, '/tmp/last'], []),
    { message: `${SCENE} resolves to /opt/plain/scene, not to itself as when the launch resolved it` });
});

test('a socket mounted over a placeholder file, or over a file at a root, is found through the mount table; a table that cannot be '
  + 'read, is empty, holds a line that is no whole mount record or names no root refuses the walk, naming why', () => {
  assert.deepEqual(walkOf(synthetic({ ...PLACEHOLDER, table: () => `${MOUNTED}${NAMESPACE}` })).sockets, ['/usr/src/docker.sock']);
  assert.deepEqual(walkOf(synthetic({ dirs: {}, mounted: { '/lib32': 'socket' } }), ['/lib32']).sockets, ['/lib32']);
  const refused = (table) => () => walkOf(synthetic({ ...PLACEHOLDER, table }));
  assert.throws(refused(() => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); }),
    { message: 'the mount table could not be read (EACCES: permission denied)' });
  assert.throws(refused(() => ''), { message: 'the mount table is empty' });
  for (const line of ['40 1 8:1', '40 1 8:1 /run/docker.sock /usr/src/docker.soc rw x y z -', '40 1 8:1 /x /usr/src/docker.sock rw - ext4 /dev/sda1',
    '40 1 8:1 /x /usr/src/docker.sock rw - ext4 /dev/sda1 rw extra', 'x 1 8:1 /x /usr/src/docker.sock rw - ext4 /dev/sda1 rw',
    '40 1 81 /x /usr/src/docker.sock rw - ext4 /dev/sda1 rw', '40 1 8:1 x /usr/src/docker.sock rw - ext4 /dev/sda1 rw',
    '44 1 0:4 net:[4026532767] /run/docker/netns/default rw - ext4 /dev/sda1 rw', '44 1 0:4 net:[x] /run/docker/netns/default rw - nsfs nsfs rw',
    '44 1 0:4 net:[4026532767] run/docker/netns/default rw - nsfs nsfs rw']) {
    assert.throws(refused(() => `${ROOT_ONLY}${line}\n`), { message: `line 2 of the mount table is no mount record: ${JSON.stringify(line)}` });
  }
  assert.throws(refused(() => '40 1 8:1 / /usr rw - ext4 /dev/sda1 rw\n'), { message: 'the mount table names no root mount' });
});

test('a directory whose entries cannot be listed with their types is read by name, each entry looked up, never taken as empty; '
  + 'a socket under /etc is found as under /usr', () => {
  const host = synthetic({ dirs: { '/usr': { lib: 'dir' }, '/usr/lib': { 'agent.sock': 'socket', 'libc.so': 'file' }, '/etc': { 'relay.sock': 'socket' } },
    fail: { 'list /usr/lib': 'EIO' } });
  assert.deepEqual(walkOf(host, ['/usr', '/etc']).sockets, ['/usr/lib/agent.sock', '/etc/relay.sock']);
});

test('a launch\'s own check reads its trees whole, then the system paths as they are', () => {
  const host = synthetic({ dirs: { '/tmp/scene': { 'agent.sock': 'socket' } }, links: { '/bin': 'usr/bin' }, mounted: { '/bin': 'link' } });
  assert.deepEqual(checkLaunch(host, ['/tmp/scene', '/tmp/gone'], ['/bin', '/lib32']),
    { view: { '/bin': { kind: 'link', link: 'usr/bin' }, '/lib32': { kind: 'absent' } }, sockets: ['/tmp/scene/agent.sock'] });
});
