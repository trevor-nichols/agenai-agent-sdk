// ------------------------------------------------------------------------------------------------
//                homeGuard.test.ts - The suite's guard fails a test that reaches the real home (checklist 12)
// ------------------------------------------------------------------------------------------------
// Each case runs a child Node process under the guard (or a copy of it placed elsewhere) and reads its
// exit status and report: real paths are compared, child environments carry the throwaway home, every
// value naming the home fails or is cleared whatever its name, CommonJS's global folders follow the
// throwaway home, PATH is judged by its lookups, exemptions are exact, and the guard fails closed
// without a repository. Every child is given a throwaway stand-in home beside the real one
// (AGEN_AI_GUARD_ACCOUNT_HOME), which the guard protects as it does the real home: a case's paths and
// values point into the stand-in, so a weakened guard reaches only it. The real home stays protected
// with a stand-in supplied; the cases about the checkout's own place in the real home name it, and are
// given no stand-in, so no guard can trade the real home for one under them.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { installedClaudeCode } from './support/claudeBinary.js';
import { claudeCodeConfinable } from './support/confinement.js';

const guard = fileURLToPath(new URL('./support/homeGuard.ts', import.meta.url));
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
/** The checkout's root as the guard finds it: the nearest directory above the package with the workspace marker and a root package. */
const repositoryRoot = (() => {
  for (let directory = realpathSync(packageRoot); ; directory = dirname(directory)) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml')) && existsSync(join(directory, 'package.json'))) return directory;
    if (dirname(directory) === directory) throw new Error(`No workspace marker above ${packageRoot}`);
  }
})();
// The path alone: looking at the home through the filesystem would itself be a look at the real home. The guard gives this process
// a throwaway account home and keeps the real one.
const accountHome = (globalThis as Record<symbol, unknown>)[Symbol.for('agen-ai.accountHome')] as { account: string; path: string; reads: Set<string> };
const realHome = resolve(accountHome.account);
const underHome = repositoryRoot.startsWith(realHome + sep);
/** `inherited`: variables the guarded child starts with, handed over by env(1) so this process's own guard never sees them. */
const run = (source: string, { inherited = [], with: loaded = guard, cwd = packageRoot, tsx = true, standIn: supplied = true }:
  { inherited?: readonly string[]; with?: string; cwd?: string; tsx?: boolean; standIn?: boolean } = {}) =>
  spawnSync('/usr/bin/env', [...(supplied ? [`AGEN_AI_GUARD_ACCOUNT_HOME=${standIn}`] : []), ...inherited, process.execPath, '--import', loaded,
    ...(tsx ? ['--import', 'tsx'] : []), '--input-type=module', '-e', source], { cwd, env: process.env, encoding: 'utf8', timeout: 30_000 });
/** A throwaway home the guard of every child protects as the real one, for the cases to point into. */
const standIn = realpathSync(mkdtempSync('/tmp/agen-ai-guard-account-'));
after(() => rmSync(standIn, { recursive: true, force: true }));
const probe = JSON.stringify(join(standIn, '.agen-ai-guard-probe'));
/** A directory in the stand-in home that nothing creates: only a lookup or a name ever points there. */
const homeBin = (name = 'bin') => join(standIn, `.agen-ai-guard-${name}`);

test('the suite runs with a throwaway HOME and CLAUDE_CONFIG_DIR', () => {
  assert.notEqual(process.env.HOME, accountHome.account);
  assert.ok(!`${userInfo().homedir}${sep}`.startsWith(`${realHome}${sep}`), 'the account home it falls back to is throwaway too');
  assert.equal(process.env.CLAUDE_CONFIG_DIR, join(process.env.HOME!, '.claude'));
});

test('a read of the home through a symlink outside it is the home', () => {
  const outside = mkdtempSync('/tmp/agen-ai-guard-link-');
  try {
    const link = join(outside, 'home');
    assert.equal(spawnSync('ln', ['-s', standIn, link]).status, 0);
    const result = run(`import { readFileSync } from 'node:fs'; try { readFileSync(${JSON.stringify(join(link, '.agen-ai-guard-probe'))}); } catch {}`);
    assert.notEqual(result.status, 0, 'the read through the link went on');
    assert.ok(result.stderr.includes(`readFileSync ${join(link, '.agen-ai-guard-probe')} (${join(standIn, '.agen-ai-guard-probe')})`), result.stderr);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('a run stopped before its own cleanup leaves one root, which the next run removes once that process has gone', () => {
  const base = mkdtempSync('/tmp/agen-ai-guard-tmpbase-');
  try {
    const record = JSON.stringify(join(base, 'root.txt'));
    // Its temporary paths are created, then it is killed before its exit handler can remove them.
    run(`import { mkdtempSync, writeFileSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
      mkdtempSync(join(tmpdir(), 'agen-ai-claude-replay-')); writeFileSync(${record}, tmpdir()); process.kill(process.pid, 'SIGKILL');`,
    { inherited: [`TMPDIR=${base}`] });
    const root = readFileSync(join(base, 'root.txt'), 'utf8');
    assert.ok(root.startsWith(realpathSync(base) + sep) && existsSync(root), 'the stopped run left its one root');
    assert.equal(run('process.stdout.write("next");', { inherited: [`TMPDIR=${base}`] }).status, 0);
    assert.equal(existsSync(root), false, 'the next run removed it');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a subprocess started without a throwaway HOME, or without CLAUDE_CONFIG_DIR, fails the test process', () => {
  for (const [env, reason] of [['{ PATH: "/usr/bin:/bin" }', /without a throwaway HOME/u],
    ['{ PATH: "/usr/bin:/bin", HOME: process.env.HOME }', /without a throwaway CLAUDE_CONFIG_DIR/u]] as const) {
    const result = run(`import { spawnSync } from 'node:child_process'; try { spawnSync('/usr/bin/true', [], { env: ${env} }); } catch {}`);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
  }
});

test('every XDG_* directory and TMPDIR leave the home before anything is created, and a child given one in the home fails', () => {
  mkdirSync(join(standIn, '.agen-ai-guard-tmp'), { recursive: true });
  const inherited = [`XDG_CONFIG_HOME=${join(standIn, '.config')}`, 'XDG_EXTRA_DIR=/opt/agen-ai-extra', `TMPDIR=${join(standIn, '.agen-ai-guard-tmp')}`];
  const shown = run(`import { tmpdir } from 'node:os'; process.stdout.write(JSON.stringify({ tmp: tmpdir(),
    xdg: Object.entries(process.env).filter(([key]) => key.startsWith('XDG_')), home: process.env.HOME }));`, { inherited });
  assert.equal(shown.status, 0, shown.stderr);
  const facts = JSON.parse(shown.stdout) as { tmp: string; xdg: [string, string][]; home: string };
  for (const path of [facts.tmp, facts.home, ...facts.xdg.map(([, value]) => value)]) {
    assert.ok(![realHome, standIn].some((home) => realpathOr(path).startsWith(home + sep)), path);
  }
  assert.equal(facts.xdg.some(([key]) => key === 'XDG_EXTRA_DIR'), false, 'an unknown XDG_* variable is cleared');
  const child = run(`import { spawnSync } from 'node:child_process'; try { spawnSync('/usr/bin/true', [], { env: { ...process.env,
    XDG_DATA_HOME: ${JSON.stringify(join(standIn, '.local', 'share'))} } }); } catch {}`);
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /XDG_DATA_HOME in the real home/u);
});

test('a child given any value naming the real home, a list entry, a ~ form or a file: URL included, fails the test process', () => {
  // The `~` form names the account's own home: the one value here that points into the real home, which nothing starts with.
  const values = { FPATH: `/usr/share/zsh/site-functions:${join(standIn, '.zfunc')}`, ZDOTDIR: '~/.zsh',
    NODE_PATH: `/usr/lib/node_modules:${join(standIn, '.node_modules')}`, NPM_CONFIG_USERCONFIG: pathToFileURL(join(standIn, '.npmrc')).href };
  const result = run(`import { spawnSync } from 'node:child_process';
    for (const [name, value] of Object.entries(${JSON.stringify(values)})) try { spawnSync('/usr/bin/true', [], { env: { ...process.env, [name]: value } }); } catch {}`);
  assert.notEqual(result.status, 0);
  for (const name of Object.keys(values)) assert.match(result.stderr, new RegExp(`spawnSync with ${name} in the real home`, 'u'));
});

test('inherited values naming the real home never reach a child: a list keeps its other entries, PATH included, and exempt ones stay', () => {
  const inherited = [`FPATH=/usr/share/zsh:${join(standIn, '.zfunc')}`, `ZDOTDIR=${standIn}`, `NODE_PATH=${join(standIn, 'lib')}:/usr/lib/node`,
    `PATH=${homeBin()}:${process.env.PATH}`, `INIT_CWD=${packageRoot}`, `OLDPWD=${standIn}`, `npm_execpath=${join(homeBin('pnpm'), 'pnpm.cjs')}`];
  const shown = run(`import { execSync, spawnSync } from 'node:child_process'; execSync('true');
    const node = spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim();
    const { FPATH, ZDOTDIR, NODE_PATH, PATH, INIT_CWD, OLDPWD, npm_execpath } = process.env;
    process.stdout.write(JSON.stringify({ FPATH, ZDOTDIR: ZDOTDIR ?? null, NODE_PATH, PATH, INIT_CWD, OLDPWD: OLDPWD ?? null,
      npm_execpath: npm_execpath ?? null, node }));`, { inherited });
  assert.equal(shown.status, 0, shown.stderr);
  const { PATH, ...rest } = JSON.parse(shown.stdout) as Record<string, string | null>;
  assert.deepEqual(rest, { FPATH: '/usr/share/zsh', ZDOTDIR: null, NODE_PATH: '/usr/lib/node', INIT_CWD: packageRoot, OLDPWD: null,
    npm_execpath: null, node: realpathSync(process.execPath) });
  assert.deepEqual(PATH!.split(':'), process.env.PATH!.split(':'), 'only the entry in the home is gone');
});

test('this process\'s CommonJS global folders follow the throwaway HOME and the cleaned NODE_PATH, never the real home\'s', () => {
  const shown = run(`import { createRequire } from 'node:module';
    process.stdout.write(JSON.stringify({ home: process.env.HOME, paths: createRequire(process.cwd() + '/').resolve.paths('agen-ai-guard-missing') }));`,
  { inherited: [`NODE_PATH=${join(standIn, 'lib')}:/usr/lib/node`] });
  assert.equal(shown.status, 0, shown.stderr);
  const { home, paths } = JSON.parse(shown.stdout) as { home: string; paths: string[] };
  const global = paths.filter((path) => basename(path) !== 'node_modules');
  assert.deepEqual(global.slice(0, 3), ['/usr/lib/node', join(home, '.node_modules'), join(home, '.node_libraries')]);
});

test('an inherited PATH entry in the real home holding this Node becomes a directory with only that Node', (t) => {
  if (!realpathSync(process.execPath).startsWith(realHome + sep)) return t.skip('This Node is not in the real home here.');
  const shown = run(`import { spawnSync } from 'node:child_process';
    process.stdout.write(JSON.stringify({ home: process.env.HOME, PATH: process.env.PATH,
      node: spawnSync('node', ['-p', 'process.execPath'], { encoding: 'utf8' }).stdout.trim() }));`,
  { inherited: [`PATH=${dirname(process.execPath)}:/usr/bin:/bin`], standIn: false });
  assert.equal(shown.status, 0, shown.stderr);
  const { home, PATH, node } = JSON.parse(shown.stdout) as Record<string, string>;
  assert.equal(PATH, `${join(home!, '.agen-ai-node')}:/usr/bin:/bin`);
  assert.equal(node, realpathSync(process.execPath));
});

test('a bare command whose PATH lookup tries an entry in the real home fails the test process, one found first passes', () => {
  const looked = run(`import { spawnSync } from 'node:child_process';
    try { spawnSync('claude', ['--version'], { env: { ...process.env, PATH: ${JSON.stringify(`${homeBin()}:/usr/bin:/bin`)} } }); } catch {}`);
  assert.notEqual(looked.status, 0);
  assert.match(looked.stderr, /spawnSync looks claude up in the real home through PATH/u);
  const found = run(`import { spawnSync } from 'node:child_process';
    process.exitCode = spawnSync('true', [], { env: { ...process.env, PATH: ${JSON.stringify(`/usr/bin:/bin:${homeBin()}`)} } }).status ?? 3;`);
  assert.equal(found.status, 0, found.stderr);
});

test('a shell or env(1) started with any PATH entry in the real home fails the test process, whatever it runs', () => {
  const result = run(`import { execSync, spawnSync } from 'node:child_process';
    const env = (name) => ({ ...process.env, PATH: '/usr/bin:/bin:' + ${JSON.stringify(standIn)} + '/.agen-ai-guard-' + name });
    try { execSync('true', { env: env('exec') }); } catch {}
    try { spawnSync('true', [], { env: env('option'), shell: true }); } catch {}
    try { spawnSync('/bin/sh', ['-c', 'true'], { env: env('program') }); } catch {}
    try { spawnSync('/usr/bin/env', ['true'], { env: env('env') }); } catch {}`);
  assert.notEqual(result.status, 0);
  for (const [operation, launcher, name] of [['execSync', 'sh', 'exec'], ['spawnSync', 'sh', 'option'], ['spawnSync', 'sh', 'program'],
    ['spawnSync', 'env', 'env']]) {
    assert.ok(result.stderr.includes(`${operation} runs ${launcher} with PATH in the real home (${homeBin(name)})`), result.stderr);
  }
});

test('a script is judged by its #! interpreter as the kernel runs it: env(1)\'s command by env\'s own PATH lookup, a shell by every entry', () => {
  const scripts = mkdtempSync(join(tmpdir(), 'agen-ai-guard-scripts-'));
  try {
    const script = (name: string, body: string) => {
      writeFileSync(join(scripts, name), body, { mode: 0o755 });
      return JSON.stringify(join(scripts, name));
    };
    const [tool, node, shell] = [script('tool', '#!/usr/bin/env -S agen-ai-guard-tool --flag\n'),
      script('node', '#!/usr/bin/env node\nprocess.exit(0);\n'), script('shell', '#!/bin/sh\ntrue\n')];
    const refused = run(`import { spawnSync } from 'node:child_process';
      try { spawnSync(${tool}, [], { env: { ...process.env, PATH: ${JSON.stringify(`${homeBin()}:/usr/bin:/bin`)} } }); } catch {}
      try { spawnSync(${shell}, [], { env: { ...process.env, PATH: ${JSON.stringify(`/usr/bin:/bin:${homeBin('script')}`)} } }); } catch {}`);
    assert.notEqual(refused.status, 0);
    assert.ok(refused.stderr.includes(`spawnSync looks agen-ai-guard-tool up in the real home through PATH (${join(homeBin(), 'agen-ai-guard-tool')})`), refused.stderr);
    assert.ok(refused.stderr.includes(`spawnSync runs sh with PATH in the real home (${homeBin('script')})`), refused.stderr);
    const found = run(`import { spawnSync } from 'node:child_process';
      process.exitCode = spawnSync(${node}, [], { env: { ...process.env, PATH: ${JSON.stringify(`${dirname(process.execPath)}:/usr/bin:/bin:${homeBin()}`)} } }).status ?? 3;`);
    assert.equal(found.status, 0, found.stderr);
  } finally {
    rmSync(scripts, { recursive: true, force: true });
  }
});

test('a value naming the SDK\'s bundled claude in the repository passes as the SDK starts it, and the same names into the home fail', (t) => {
  const bundled = installedClaudeCode();
  if (bundled === undefined) return t.skip('The SDK ships no Claude Code for this platform here.');
  if (!claudeCodeConfinable()) return t.skip('No sandbox can confine Claude Code to loopback here.');
  // The child launches it as every test does: confined, in the throwaway home of its own environment (the values name nothing the launch
  // binds); it reports the sandbox it started, which a Linux launch starts through env(1).
  const start = (values: Record<string, string>) => run(`import { spawnSync } from 'node:child_process';
    import { basename } from 'node:path';
    import { confined } from ${JSON.stringify(pathToFileURL(join(packageRoot, 'tests', 'support', 'confinement.ts')).href)};
    let started = 'nothing', status;
    try { const [command, args] = confined(${JSON.stringify(bundled)}, ['--version'], undefined, { env: process.env });
      status = spawnSync(command, args, { env: { ...process.env, ...${JSON.stringify(values)} } }).status;
      started = basename([command, ...args].find((arg) => /\\/(sandbox-exec|bwrap)$/u.test(arg)) ?? command); } catch {}
    process.stdout.write(started + ' ' + String(status));`);
  const passed = start({ AGEN_AI_CLAUDE_CODE_EXECUTABLE: bundled, XDG_DATA_DIRS: `${dirname(bundled)}:/usr/share` });
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /^(sandbox-exec|bwrap) 0$/u, 'the bundled claude ran, confined');
  const refused = start({ AGEN_AI_CLAUDE_CODE_EXECUTABLE: join(standIn, '.local', 'bin', 'claude'), XDG_DATA_DIRS: `${homeBin('share')}:/usr/share` });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /spawnSync with AGEN_AI_CLAUDE_CODE_EXECUTABLE in the real home/u);
  assert.equal(refused.stdout, 'nothing undefined', 'refused before it started');
});

test('without a repository marker the guard exempts nothing, wherever the checkout lives', () => {
  // Five levels below `/` as a real path: the depth at which a guessed root would be the filesystem root. The child reads only
  // the copy and the probe (no tsx, a working directory beside the copy), so where this checkout lives cannot matter.
  const outside = mkdtempSync('/tmp/agen-ai-guard-copy-');
  try {
    const depth = realpathSync(outside).split(sep).filter(Boolean).length;
    const copy = join(outside, ...['a', 'b', 'c', 'd'].slice(0, Math.max(0, 5 - depth)), 'homeGuard.ts');
    mkdirSync(dirname(copy), { recursive: true });
    copyFileSync(guard, copy);
    const result = run(`import { readFileSync } from 'node:fs'; try { readFileSync(${probe}); } catch {}`, { with: copy, cwd: outside, tsx: false });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /reached the real home/u);
    assert.match(result.stderr, /\.agen-ai-guard-probe/u);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test('an archive copy whose node_modules resolve into this checkout reads its dependencies there', (t) => {
  if (!underHome) return t.skip('The checkout is not under the real home here.');
  const copy = mkdtempSync(join(tmpdir(), 'agen-ai-guard-archive-'));
  try {
    writeFileSync(join(copy, 'pnpm-workspace.yaml'), readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml')));
    writeFileSync(join(copy, 'package.json'), readFileSync(join(repositoryRoot, 'package.json')));
    symlinkSync(join(repositoryRoot, 'node_modules'), join(copy, 'node_modules'));
    const support = join(copy, relative(repositoryRoot, realpathSync(packageRoot)), 'tests', 'support');
    mkdirSync(support, { recursive: true });
    copyFileSync(guard, join(support, 'homeGuard.ts'));
    const result = run(`import { readFileSync, realpathSync } from 'node:fs';
      readFileSync(realpathSync(${JSON.stringify(join(copy, 'node_modules', 'tsx', 'package.json'))}));`,
    { with: join(support, 'homeGuard.ts'), cwd: dirname(dirname(support)), standIn: false });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});

test('a resolver walking up looks into each ancestor\'s node_modules, and nothing else above the root is open to it', (t) => {
  if (!underHome) return t.skip('The checkout is not under the real home here.');
  const walk = `import { existsSync, readFileSync, statSync } from 'node:fs'; import { dirname, join } from 'node:path';
    for (let directory = ${JSON.stringify(repositoryRoot)}; dirname(directory) !== directory; directory = dirname(directory)) {
      const found = join(dirname(directory), 'node_modules', '@anthropic-ai', 'claude-agent-sdk-${process.platform}-${process.arch}', 'package.json');
      if (existsSync(found)) readFileSync(found); try { statSync(dirname(found)); } catch {}
    }`;
  const walked = run(walk, { standIn: false });
  assert.equal(walked.status, 0, walked.stderr);
  const listed = run(`import { readdirSync, readFileSync } from 'node:fs';
    try { readdirSync(${JSON.stringify(join(dirname(repositoryRoot), 'node_modules'))}); } catch {}
    try { readFileSync(${JSON.stringify(join(dirname(repositoryRoot), 'notes.txt'))}); } catch {}`, { standIn: false });
  assert.notEqual(listed.status, 0);
  assert.match(listed.stderr, /readdirSync/u);
  assert.match(listed.stderr, /notes\.txt/u);
});

test('the repository and the throwaway home stay readable', () => {
  const result = run(`import { readFileSync, writeFileSync } from 'node:fs'; readFileSync('package.json'); writeFileSync(process.env.HOME + '/probe', 'ok');`);
  assert.equal(result.status, 0, result.stderr);
});

test('a directory above the repository may be resolved, never listed', (t) => {
  if (!underHome) return t.skip('The checkout is not under the real home here.');
  const above = JSON.stringify(accountHome.account);
  assert.equal(run(`import { lstatSync } from 'node:fs'; lstatSync(${above});`, { standIn: false }).status, 0);
  assert.notEqual(run(`import { readdirSync } from 'node:fs'; try { readdirSync(${above}); } catch {}`, { standIn: false }).status, 0);
});

function realpathOr(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}
