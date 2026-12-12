// ------------------------------------------------------------------------------------------------
//                isolatedHomeGuard.test.ts - The home guard sees through symlinks, child environments and every XDG location (round 19 item 8)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const pkg = fileURLToPath(new URL('..', import.meta.url));
const guard = fileURLToPath(new URL('./support/isolatedHome.mjs', import.meta.url));
/** The account's home: never touched here, only named to the guarded process. */
const accountHome = userInfo().homedir;

/** A guarded process running `code` (an ES module) with `extra` in its environment, from the package or a copy's guard. */
function guarded(code: string, extra: Record<string, string> = {}, from = { cwd: pkg, guard }) {
  const run = spawnSync(process.execPath, ['--import', from.guard, '--import', import.meta.resolve('tsx'), '--input-type=module', '-e', code,
    accountHome], { cwd: from.cwd, encoding: 'utf8', env: { ...process.env, ...extra }, timeout: 20_000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

test('review 33 B: the temporary root is the guarded process\'s own, private, inside the shared one and never it, and removed as it exits', () => {
  const shared = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-guard-shared-')));
  const run = guarded(`import { statSync } from 'node:fs'; import { tmpdir } from 'node:os';
    process.stdout.write(JSON.stringify({ root: tmpdir(), mode: statSync(tmpdir()).mode & 0o777 }));`, { TMPDIR: shared });
  const { root, mode } = JSON.parse(run.stdout) as { root: string; mode: number };
  assert.deepEqual({ status: run.status, parent: dirname(root), mode, kept: existsSync(root) }, { status: 0, parent: shared, mode: 0o700, kept: false });
});

test('a path reaching the real home through a symlink fails the suite', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'agen-ai-guard-link-')), 'home');
  // `ln` names the home only as a link target; nothing here opens it.
  execFileSync('ln', ['-s', accountHome, link]);
  const run = guarded(`import { existsSync } from 'node:fs'; existsSync(${JSON.stringify(join(link, 'agen-ai-guard-probe-absent'))});`);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Tests reached the real home .*\n.*agen-ai-guard-probe-absent/u);
});

test('a child process given the real home as HOME, or no HOME at all, fails the suite', () => {
  const given = guarded(`import { spawnSync } from 'node:child_process';
    spawnSync('/nonexistent/agen-ai-guard-child', [], { env: { ...process.env, HOME: process.argv[1] } });`);
  assert.equal(given.status, 1);
  assert.match(given.stderr, /Tests reached the real home /u);
  const without = guarded(`import { spawnSync } from 'node:child_process';
    spawnSync('/nonexistent/agen-ai-guard-child', [], { env: { PATH: process.env.PATH } });`);
  assert.equal(without.status, 1);
  assert.match(without.stderr, /a child process given an environment without HOME/u);
});

test('a dangling symlink whose target lies in the real home fails the suite: a write through it would land there', () => {
  const link = join(mkdtempSync(join(tmpdir(), 'agen-ai-guard-dangling-')), 'link');
  // `ln` names the home only as the link's target; nothing here opens it, and the target does not exist.
  execFileSync('ln', ['-s', join(accountHome, 'agen-ai-guard-dangling-absent'), link]);
  const run = guarded(`import { statSync } from 'node:fs'; try { statSync(${JSON.stringify(link)}); } catch {}`);
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Tests reached the real home .*\n.*agen-ai-guard-dangling-absent/u);
});

test('the provider\'s lookup of the installed OpenCode may check the `opencode` candidate in each PATH directory, the home\'s '
  + 'included, and nothing else there', () => {
  const directory = join(accountHome, 'agen-ai-guard-path-absent');
  const PATH = `${process.env.PATH}:${directory}`;
  const lookup = guarded(`import { existsSync } from 'node:fs'; existsSync(${JSON.stringify(join(directory, 'opencode'))});`, { PATH });
  assert.equal(lookup.status, 0, lookup.stderr);
  const other = guarded(`import { existsSync } from 'node:fs'; existsSync(${JSON.stringify(join(directory, 'opencode-other'))});`, { PATH });
  assert.equal(other.status, 1);
  assert.match(other.stderr, /Tests reached the real home .*\n.*opencode-other/u);
});

test('review 20: the Linux OpenCode the trace runs (AGEN_AI_OPENCODE_TRACE_BINARY) is exempt as that file only, kept for the trace '
  + 'even under the real home; a file beside it is not', () => {
  // Inherited, as a trace run sets it: this process names the home only as an argument to `env`.
  const binary = join(accountHome, 'agen-ai-guard-trace-absent', 'opencode');
  const assignment = [`AGEN_AI_OPENCODE_TRACE_BINARY=${binary}`];
  const kept = guardedThrough(assignment, "import { existsSync } from 'node:fs'; console.log(String(process.env.AGEN_AI_OPENCODE_TRACE_BINARY));"
    + ' existsSync(process.env.AGEN_AI_OPENCODE_TRACE_BINARY);');
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(kept.stdout.trim(), binary);
  const beside = guardedThrough(assignment, `import { existsSync } from 'node:fs'; existsSync(${JSON.stringify(join(dirname(binary), 'opencode-other'))});`);
  assert.equal(beside.status, 1);
  assert.match(beside.stderr, /Tests reached the real home .*\n.*opencode-other/u);
});

test('realpathSync.native and realpath.native reaching the real home fail the suite', () => {
  for (const call of ['fs.realpathSync.native(probe)', 'await new Promise((done) => fs.realpath.native(probe, () => done()))']) {
    const run = guarded(`import fs from 'node:fs'; import { join } from 'node:path'; const probe = join(process.argv[1], 'agen-ai-guard-probe-absent');
      try { ${call}; } catch {}`);
    assert.equal(run.status, 1, call);
    assert.match(run.stderr, /Tests reached the real home .*\n.*agen-ai-guard-probe-absent/u, call);
  }
});

test('a child inheriting the environment as it stands at the spawn, after a test set HOME to the real home or removed it, fails the suite', () => {
  const given = guarded(`import { spawnSync } from 'node:child_process'; process.env.HOME = process.argv[1];
    spawnSync('/nonexistent/agen-ai-guard-child', []);`);
  assert.equal(given.status, 1);
  assert.match(given.stderr, /Tests reached the real home /u);
  const without = guarded(`import { spawnSync } from 'node:child_process'; delete process.env.HOME;
    spawnSync('/nonexistent/agen-ai-guard-child', []);`);
  assert.equal(without.status, 1);
  assert.match(without.stderr, /a child process given an environment without HOME/u);
});

test('above the repository\'s root only the node_modules directories module resolution looks in are exempt', (t) => {
  let root = realpathSync(pkg);
  while (!existsSync(join(root, 'pnpm-workspace.yaml')) && dirname(root) !== root) root = dirname(root);
  if (!existsSync(join(root, 'pnpm-workspace.yaml'))) return t.skip('not run from a checkout of the repository');
  const parent = dirname(root);
  const lookup = guarded(`import { existsSync } from 'node:fs'; existsSync(${JSON.stringify(join(parent, 'node_modules', 'agen-ai-guard-probe-absent'))});`);
  assert.equal(lookup.status, 0, lookup.stderr);
  const sibling = guarded(`import { existsSync } from 'node:fs'; existsSync(${JSON.stringify(join(parent, 'agen-ai-guard-probe-absent'))});`);
  // Only where the repository lies in the account's home is the directory above it guarded at all.
  assert.equal(sibling.status, parent.startsWith(`${accountHome}/`) ? 1 : 0, sibling.stderr);
});

test('every XDG location a test process inherits lies in its throwaway home, and an XDG value naming none is cleared', () => {
  const outside = mkdtempSync(join(tmpdir(), 'agen-ai-guard-xdg-'));
  const run = guarded("console.log(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([name]) => name === 'HOME' || name.startsWith('XDG_')))));",
    { XDG_RUNTIME_DIR: join(outside, 'runtime'), XDG_DATA_DIRS: `${join(outside, 'a')}:${join(outside, 'b')}`, XDG_SESSION_TYPE: 'tty' });
  assert.equal(run.status, 0, run.stderr);
  const { HOME: home, XDG_SESSION_TYPE: session, ...locations } = JSON.parse(run.stdout) as Record<string, string>;
  assert.equal(session, undefined);
  assert.ok(['XDG_RUNTIME_DIR', 'XDG_DATA_DIRS', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'].every((name) => name in locations));
  assert.deepEqual(Object.entries(locations).filter(([, value]) => !value.startsWith(`${home}/`)), []);
});

test('a TMPDIR inside the home is moved outside it, and the throwaway home with it', () => {
  // `env` hands the child that TMPDIR, so this process never gives one an environment naming the home. Were the guard to
  // leave it, tsx would make its cache there: the test's own path, removed whatever happens.
  const probe = join(accountHome, `agen-ai-guard-tmp-${process.pid}-absent`);
  try {
    const run = spawnSync('/usr/bin/env', [`TMPDIR=${probe}`, process.execPath, '--import', guard, '--import', import.meta.resolve('tsx'),
      '--input-type=module', '-e', "import { tmpdir } from 'node:os'; console.log(JSON.stringify([tmpdir(), process.env.HOME]));"],
    { cwd: pkg, encoding: 'utf8', env: process.env, timeout: 20_000 });
    assert.equal(run.status, 0, run.stderr);
    for (const path of JSON.parse(run.stdout) as string[]) assert.ok(!path.startsWith(`${accountHome}/`), path);
  } finally {
    execFileSync('rm', ['-rf', probe]);
  }
});

test('from an archive copy whose node_modules links into a checkout of the repository, that checkout is the repository\'s; '
  + 'a copy with no checkout found exempts nothing', () => {
  const copy = mkdtempSync(join(tmpdir(), 'agen-ai-guard-copy-'));
  mkdirSync(join(copy, 'tests', 'support'), { recursive: true });
  for (const file of ['isolatedHome.mjs', 'loopbackNetwork.mjs', 'sendCensus.mjs']) copyFileSync(join(dirname(guard), file), join(copy, 'tests', 'support', file));
  copyFileSync(join(pkg, 'package.json'), join(copy, 'package.json'));
  const from = { cwd: copy, guard: join(copy, 'tests', 'support', 'isolatedHome.mjs') };
  const probe = `import { existsSync } from 'node:fs'; existsSync(${JSON.stringify(join(accountHome, 'agen-ai-guard-probe-absent'))});`;
  const closed = guarded(probe, {}, from);
  assert.equal(closed.status, 1, 'no workspace: the home stays guarded');
  symlinkSync(join(pkg, 'node_modules'), join(copy, 'node_modules'));
  const dependency = realpathSync(join(pkg, 'node_modules', 'zod', 'package.json'));
  const linked = guarded(`import { readFileSync } from 'node:fs'; readFileSync(${JSON.stringify(dependency)});`, {}, from);
  assert.equal(linked.status, 0, linked.stderr);
  assert.equal(guarded(probe, {}, from).status, 1, 'the home outside the repository stays guarded');
});

test('a path through a regular file or an unreadable directory gets Node\'s own answer under the guard: existsSync false, access rejecting', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agen-ai-guard-notdir-'));
  writeFileSync(join(directory, 'file'), '');
  mkdirSync(join(directory, 'locked'), { mode: 0o000 });
  try {
    const [through, locked] = [join(directory, 'file', 'x'), join(directory, 'locked', 'x')].map((path) => JSON.stringify(path));
    const run = guarded(`import fs from 'node:fs'; const access = fs.promises.access(${through});
      console.log(JSON.stringify([fs.existsSync(${through}), fs.existsSync(${locked}), access instanceof Promise, await access.then(() => 'resolved', (error) => error.code)]));`);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout), [false, false, true, 'ENOTDIR']);
  } finally {
    chmodSync(join(directory, 'locked'), 0o700);
  }
});

/** A guarded process started through `env`, so the variables naming the home reach it without this process giving a child them. */
function guardedThrough(assignments: readonly string[], code: string) {
  const run = spawnSync('/usr/bin/env', [...assignments, process.execPath, '--import', guard, '--import', import.meta.resolve('tsx'), '--input-type=module',
    '-e', code, accountHome], { cwd: pkg, encoding: 'utf8', env: process.env, timeout: 20_000 });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

test('a child given any value naming the real home fails the suite, whatever its name (FPATH, ZDOTDIR); a tool inside the repository '
  + 'passes, and one the test process inherits is cleared before any child sees it', () => {
  const named = guarded(`import { spawnSync } from 'node:child_process'; spawnSync('/nonexistent/agen-ai-guard-child', [],
    { env: { ...process.env, FPATH: \`/usr/share/zsh${delimiter}\${process.argv[1]}/.zfunc\`, ZDOTDIR: process.argv[1] } });`);
  assert.equal(named.status, 1);
  assert.match(named.stderr, /a child's FPATH/u);
  assert.match(named.stderr, /a child's ZDOTDIR/u);
  const tool = guarded(`import { spawnSync } from 'node:child_process'; spawnSync('/nonexistent/agen-ai-guard-child', [],
    { env: { ...process.env, TOOL_PATH: ${JSON.stringify(join(pkg, 'node_modules', '.bin', 'tsx'))} } });`);
  assert.equal(tool.status, 0, tool.stderr);
  const inherited = guardedThrough([`FPATH=${join(accountHome, '.zfunc')}`, `ZDOTDIR=${accountHome}`],
    "import { spawnSync } from 'node:child_process'; console.log(String(process.env.FPATH), String(process.env.ZDOTDIR)); spawnSync('/nonexistent/agen-ai-guard-child', []);");
  assert.equal(inherited.status, 0, inherited.stderr);
  assert.equal(inherited.stdout.trim(), 'undefined undefined');
});

test('a command a child runs by name is checked by the executable its PATH lookup resolves to, shell or not', () => {
  // A stand-in home for the guarded process, so the executable its lookup finds there is never in the account's own.
  const home = mkdtempSync(join(tmpdir(), 'agen-ai-guard-standin-'));
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'agen-ai-guard-tool'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const extra = { HOME: home, PATH: `${join(home, 'bin')}${delimiter}${process.env.PATH}` };
  for (const call of ["spawnSync('agen-ai-guard-tool')", "execSync('agen-ai-guard-tool --flag')", "spawnSync('sh', ['-c', 'agen-ai-guard-tool && true'])"]) {
    const run = guarded(`import { execSync, spawnSync } from 'node:child_process'; ${call};`, extra);
    assert.equal(run.status, 1, call);
    assert.match(run.stderr, /agen-ai-guard-tool \(run as agen-ai-guard-tool\)/u, call);
  }
  const outside = guarded("import { spawnSync } from 'node:child_process'; spawnSync('true');", extra);
  assert.equal(outside.status, 0, outside.stderr);
});

test('review 32 B P2-3: a configuration file OpenCode\'s discovery finds above the throwaway roots (`/`, the temporary directory, '
  + 'a directory between) is answered from the host root, never the machine', async () => {
  const { openCodeHostFiles } = await import('./support/hostPaths.js');
  const temporary = realpathSync(tmpdir());
  const above = [join('/', 'opencode.json'), join(temporary, 'opencode.jsonc'), join(dirname(temporary), '.opencode', 'opencode.json')];
  const remove = openCodeHostFiles(Object.fromEntries(above.map((path) => [path, JSON.stringify({ fixture: path })])));
  try {
    assert.deepEqual(above.map((path) => readFileSync(path, 'utf8')), above.map((path) => JSON.stringify({ fixture: path })));
  } finally {
    remove();
  }
});

test('an unresolved Unix socket link chain is refused at the guard limit', () => {
  const run = guarded(`import { symlinkSync } from 'node:fs'; import { connect } from 'node:net';
    import { tmpdir } from 'node:os'; import { join } from 'node:path';
    for (let i = 0; i < 36; i++) symlinkSync('link-' + (i + 1), join(tmpdir(), 'link-' + i));
    connect(join(tmpdir(), 'link-0')).on('error', error => console.log(error.code));`);
  assert.equal(run.stdout.trim(), 'ENETUNREACH');
  assert.equal(run.status, 1);
});
