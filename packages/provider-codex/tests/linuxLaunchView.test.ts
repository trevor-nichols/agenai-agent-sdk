// ------------------------------------------------------------------------------------------------
//                linuxLaunchView.test.ts - A Linux launch binds only what it runs from, and refuses a read-only tree that holds a socket - Dependencies: linuxLaunchView
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { linuxInstallOf, linuxSocketFree } from './support/linuxLaunchView.js';

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const put = (root: string, file: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), ''); };
/** A socket another process listens on at `path`, until the test ends. */
async function listener(t: test.TestContext, path: string): Promise<void> {
  const server = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => server.listen(path, resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
}

test("a launch binds a binary's own install, the npm package whose `bin` names it or its file alone, never a project, a home, `/` or a directory above them", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-install-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  put(home, 'package.json');
  writeFileSync(join(home, 'package.json'), JSON.stringify({ name: 'a-home-that-has-a-manifest' }));
  put(home, 'bin/codex');
  put(base, 'release/package/vendor/x86_64-unknown-linux-musl/bin/codex');
  writeFileSync(join(base, 'release/package/package.json'),
    JSON.stringify({ name: '@openai/codex-linux-x64', bin: { codex: 'vendor/x86_64-unknown-linux-musl/bin/codex' } }));
  put(base, 'tools/unnamed/package.json');
  put(base, 'tools/unnamed/bin/codex');
  // A project whose root manifest names the project, holding a hand-placed binary, and a package whose `bin` names another file.
  put(base, 'project/tools/bin/codex');
  writeFileSync(join(base, 'project/package.json'), JSON.stringify({ name: 'some-project' }));
  put(base, 'other/bin/codex');
  put(base, 'other/bin/other');
  writeFileSync(join(base, 'other/package.json'), JSON.stringify({ name: 'other', bin: 'bin/other' }));
  // A Codex release as its platform package ships it: no `bin` in the package's manifest, its own `codex-package.json` naming its entry point.
  put(base, 'platform/package/vendor/x86_64-unknown-linux-musl/bin/codex');
  writeFileSync(join(base, 'platform/package/package.json'), JSON.stringify({ name: '@openai/codex', version: '0.172.0-linux-x64' }));
  writeFileSync(join(base, 'platform/package/vendor/x86_64-unknown-linux-musl/codex-package.json'), JSON.stringify({ layoutVersion: 1, entrypoint: 'bin/codex' }));
  const installs = {
    homeBin: linuxInstallOf(join(home, 'bin/codex'), [home]),
    npmPackage: linuxInstallOf(join(base, 'release/package/vendor/x86_64-unknown-linux-musl/bin/codex'), [home]),
    unnamedManifest: linuxInstallOf(join(base, 'tools/unnamed/bin/codex'), [home]),
    projectManifest: linuxInstallOf(join(base, 'project/tools/bin/codex'), [home]),
    anotherBin: linuxInstallOf(join(base, 'other/bin/codex'), [home]),
    codexRelease: linuxInstallOf(join(base, 'platform/package/vendor/x86_64-unknown-linux-musl/bin/codex'), [home]),
    underRoot: linuxInstallOf('/codex', [home]),
    oneLevelDown: linuxInstallOf('/opt/codex', [home]),
  };
  assert.deepEqual(installs, {
    homeBin: join(home, 'bin/codex'), npmPackage: join(base, 'release/package'), unnamedManifest: join(base, 'tools/unnamed/bin/codex'),
    projectManifest: join(base, 'project/tools/bin/codex'), anotherBin: join(base, 'other/bin/codex'),
    codexRelease: join(base, 'platform/package/vendor/x86_64-unknown-linux-musl'), underRoot: '/codex', oneLevelDown: '/opt/codex',
  });
});

/**
 * What a launch's view takes from `PATH` in a process whose run began with `home` as its home, as the home guard there
 * records it: the guard fails the process on any touch of that home, `bwrap`'s lookup included.
 */
function viewIn(home: string, path: string, base: string) {
  const script = `
    import { linuxLaunchView } from './tests/support/linuxLaunchView.ts';
    import { loopbackOnly } from './tests/support/installedCodex.ts';
    const args = linuxLaunchView(${JSON.stringify(join(base, 'own'))}, { home: ${JSON.stringify(join(base, 'launch'))}, pathBefore: [${JSON.stringify(join(base, 'stand-ins'))}] }, 'codex');
    const [command] = loopbackOnly('codex', [], { home: ${JSON.stringify(join(base, 'launch'))} });
    process.stdout.write(JSON.stringify({ args, command }));`;
  return spawnSync(process.execPath, ['--import', './tests/support/homeGuard.mjs', '--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: PACKAGE, encoding: 'utf8', env: { PATH: path, HOME: home, CODEX_HOME: join(home, '.codex'), TMPDIR: process.env.TMPDIR ?? tmpdir() } });
}

test("a launch's PATH is its own directories, links to what it runs and the system's: no PATH entry is bound, and one under the run's home is not even looked in, for bubblewrap either", (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-launch-path-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  // The home the run began with, as Ubuntu's ~/.profile puts its ~/.local/bin first, holding a codex and a bwrap.
  for (const name of ['codex', 'bwrap']) {
    put(base, `home/.local/bin/${name}`);
    chmodSync(join(base, `home/.local/bin/${name}`), 0o755);
  }
  put(base, 'prefix/lib/codex/bin/codex.js');
  chmodSync(join(base, 'prefix/lib/codex/bin/codex.js'), 0o755);
  writeFileSync(join(base, 'prefix/lib/codex/package.json'), JSON.stringify({ name: '@openai/codex', bin: { codex: 'bin/codex.js' } }));
  mkdirSync(join(base, 'prefix/bin'));
  symlinkSync('../lib/codex/bin/codex.js', join(base, 'prefix/bin/codex'));
  for (const directory of ['own', 'stand-ins', 'launch']) mkdirSync(join(base, directory));
  const run = viewIn(join(base, 'home'), [join(base, 'home/.local/bin'), join(base, 'prefix/bin'), process.env.PATH].join(':'), base);
  assert.equal(run.status, 0, `${run.stderr}`);
  const { args, command } = JSON.parse(run.stdout) as { args: string[]; command: string };
  const binds = args.flatMap((arg, index) => arg === '--ro-bind' ? [args[index + 1]!] : []).filter((bound) => bound.startsWith(base));
  const setenv = args.flatMap((arg, index) => arg === '--setenv' && args[index + 1] === 'PATH' ? [args[index + 2]!] : []);
  // The launch's own links to what it runs by name, in its fresh `/tmp`.
  const codexLink = args.flatMap((arg, index) => arg === '--symlink' && basename(args[index + 2]!) === 'codex' ? [[args[index + 1]!, args[index + 2]!]] : [])[0];
  const links = codexLink === undefined ? undefined : dirname(codexLink[1]);
  assert.deepEqual({ binds, path: setenv[0]?.split(':').slice(0, 2), codex: codexLink?.[0], links: links?.startsWith('/tmp/'),
    launcher: process.platform === 'linux' ? command : 'sandbox-exec' }, {
    binds: [join(base, 'prefix/lib/codex')], path: [join(base, 'stand-ins'), links], codex: join(base, 'prefix/lib/codex/bin/codex.js'), links: true,
    launcher: process.platform === 'linux' ? '/bin/sh' : 'sandbox-exec',
  });
  assert.ok(setenv[0]!.split(':').slice(2).every((entry) => entry.startsWith('/usr/') || entry === '/sbin' || entry === '/bin'), setenv[0]);
});

test('a tree a launch would see read-only is refused when it holds a socket, or cannot be read', async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'codex-sockets-tree-')));
  t.after(() => { chmodSync(join(base, 'closed'), 0o755); rmSync(base, { recursive: true, force: true }); });
  put(base, 'plain/bin/codex');
  mkdirSync(join(base, 'held/run'), { recursive: true });
  await listener(t, join(base, 'held/run/d.sock'));
  mkdirSync(join(base, 'closed'));
  chmodSync(join(base, 'closed'), 0o000);
  assert.deepEqual([join(base, 'plain'), join(base, 'held'), join(base, 'closed'), join(base, 'plain/bin/codex')].map((path) => linuxSocketFree([path])),
    [true, false, false, true]);
});
