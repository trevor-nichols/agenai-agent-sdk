// ------------------------------------------------------------------------------------------------
//                homeGuard.test.ts - The home guard compares real paths and child environments, and fails closed - Dependencies: homeGuard
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('./support/homeGuard.mjs', import.meta.url));
/** The guard imports it beside itself. */
const NETWORK_GUARD = fileURLToPath(new URL('./support/networkGuard.mjs', import.meta.url));
const HOST_INPUTS = fileURLToPath(new URL('./support/hostInputs.mjs', import.meta.url));
const WORKSPACE = 'packages:\n  - "packages/*"\n';
const TOUCHED = /The real home was touched/u;

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

/** An original home, and a checkout copy that runs the guard, outside the home unless `inside`, with the repository marker unless `marker` is false. */
async function guardFixture(t: test.TestContext, marker = true, inside = false) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'codex-guard-fixture-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const copy = inside ? join(home, 'work', 'copy') : join(base, 'copy');
  await mkdir(join(home, '.codex'), { recursive: true });
  await mkdir(join(copy, 'tests', 'support'), { recursive: true });
  await copyFile(GUARD, join(copy, 'tests', 'support', 'homeGuard.mjs'));
  await copyFile(NETWORK_GUARD, join(copy, 'tests', 'support', 'networkGuard.mjs'));
  await copyFile(HOST_INPUTS, join(copy, 'tests', 'support', 'hostInputs.mjs'));
  await writeFile(join(copy, 'package.json'), '{ "type": "module" }\n');
  if (marker) await writeFile(join(copy, 'pnpm-workspace.yaml'), WORKSPACE);
  return { base, home, copy };
}

type Fixture = Awaited<ReturnType<typeof guardFixture>>;

/** Runs `script` under the copy's guard, with the original home as `HOME`; `env` adds to that environment. */
async function guarded(fixture: Fixture, script: string, env: Readonly<Record<string, string>> = {}) {
  const file = join(fixture.copy, 'probe.mjs');
  await writeFile(file, script);
  const child = spawnSync(process.execPath, ['--import', join(fixture.copy, 'tests', 'support', 'homeGuard.mjs'), file], {
    cwd: fixture.copy, encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH ?? '', HOME: fixture.home, CODEX_HOME: join(fixture.home, '.codex'), ...env },
  });
  assert.ifError(child.error);
  return { status: child.status, stdout: child.stdout, touched: TOUCHED.test(child.stderr), stderr: child.stderr };
}

const reads = (path: string) => `import fs from 'node:fs';\nfs.readFileSync(${JSON.stringify(path)});\n`;

// ------------------------------------------------------------------------------------------------
//                Real Paths And Environment
// ------------------------------------------------------------------------------------------------

test('a read through a link outside the home into it is caught by its real path', async (t) => {
  const fixture = await guardFixture(t);
  const secret = join(fixture.home, 'secret');
  await writeFile(secret, 'test-value-0000');
  await symlink(secret, join(fixture.base, 'link'));

  const run = await guarded(fixture, reads(join(fixture.base, 'link')));

  assert.deepEqual([run.status, run.touched, run.stderr.includes(`fs.readFileSync ${secret}`)], [1, true, true], run.stderr);
});

test('a look into a home under /home, where Linux keeps accounts, is caught there rather than answered by the host inputs', async (t) => {
  const fixture = await guardFixture(t);
  const home = `/home/codex-guard-${randomUUID()}`;
  const sentinel = join(home, 'agen-ai-guard-sentinel');
  // The host's own spelling of /home, from a process no guard rewrites.
  const hostHome = spawnSync(process.execPath, ['-p', 'require("node:fs").realpathSync("/home")'], { encoding: 'utf8' }).stdout.trim();

  const run = await guarded(fixture, `import fs from 'node:fs';\nfs.existsSync(${JSON.stringify(sentinel)});\n`, { HOME: home });

  const recorded = run.stderr.split('\n').filter((line) => /^ {2}\S/u.test(line)).map((line) => line.slice(2));
  assert.deepEqual([run.status, recorded], [1, [`fs.existsSync ${join(hostHome, sentinel.slice('/home/'.length))}`]], run.stderr);
});

test('an account home that overlaps a fixture path under /home stops the run rather than being answered by the fixture', async (t) => {
  const fixture = await guardFixture(t);
  for (const home of ['/home/codex-diagnostics', '/home/someone']) {
    const run = await guarded(fixture, 'process.stdout.write("loaded");\n', { HOME: home });
    assert.deepEqual([run.status, run.stdout], [1, ''], run.stderr);
    assert.match(run.stderr, new RegExp(`The host input \\S+ overlaps \\S*${home}`, 'u'));
  }
});

test('every XDG variable is replaced or cleared, and a child given one inside the home is caught', async (t) => {
  const fixture = await guardFixture(t);
  const share = join(fixture.home, 'share');
  const run = await guarded(fixture, `import { spawnSync } from 'node:child_process';
process.stdout.write(JSON.stringify(Object.entries(process.env).filter(([name]) => name.startsWith('XDG_'))));
spawnSync(process.execPath, ['-e', ''], { env: { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, XDG_DATA_DIRS: ${JSON.stringify(share)} } });
`, {
    XDG_RUNTIME_DIR: join(fixture.home, 'run'), XDG_DATA_DIRS: `${share}${delimiter}/usr/share`,
    XDG_CONFIG_HOME: join(fixture.home, '.config'), XDG_SESSION_TYPE: 'tty',
  });

  const inherited = JSON.parse(run.stdout) as [string, string][];
  assert.deepEqual(inherited.map(([name]) => name).sort(), ['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME']);
  assert.ok(inherited.every(([, value]) => !value.startsWith(fixture.home)), run.stdout);
  assert.deepEqual([run.status, run.stderr.includes(`env.XDG_DATA_DIRS ${share}`)], [1, true], run.stderr);
});

test('a TMPDIR inside the home moves outside it, and writing in the old one is caught', async (t) => {
  const fixture = await guardFixture(t);
  const inside = join(fixture.home, 'tmp');
  await mkdir(inside);
  const run = await guarded(fixture, `import fs from 'node:fs';
import { tmpdir } from 'node:os';
process.stdout.write(tmpdir());
fs.writeFileSync(${JSON.stringify(join(inside, 'scratch'))}, 'test-value-0000');
`, { TMPDIR: inside });

  assert.ok(!run.stdout.startsWith(fixture.home), run.stdout);
  assert.deepEqual([run.status, run.stderr.includes(`fs.writeFileSync ${join(inside, 'scratch')}`)], [1, true], run.stderr);
});

test('a child whose explicit environment has no home of its own is caught', async (t) => {
  const fixture = await guardFixture(t);
  const run = await guarded(fixture, `import { spawnSync } from 'node:child_process';
spawnSync(process.execPath, ['-e', ''], { env: { PATH: process.env.PATH } });
`);

  assert.deepEqual([run.status, run.stderr.includes('env lacks HOME'), run.stderr.includes('env lacks CODEX_HOME')], [1, true, true], run.stderr);
});

test('a child given a path in the home under any variable but PATH is caught, and the inherited ones are cleared first', async (t) => {
  const fixture = await guardFixture(t);
  const cache = join(fixture.home, '.npm');
  const library = join(fixture.home, 'lib');
  const run = await guarded(fixture, `import { spawnSync } from 'node:child_process';
process.stdout.write(String(process.env.TOOL_DIR));
spawnSync(process.execPath, ['-e', '']);
spawnSync(process.execPath, ['-e', ''], { env: { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME,
  npm_config_cache: ${JSON.stringify(cache)}, LIBRARY_PATH: ${JSON.stringify(`/usr/lib${delimiter}${library}`)} } });
`, { TOOL_DIR: join(fixture.home, 'tool') });

  assert.deepEqual([run.status, run.stdout, run.stderr.includes(`env.npm_config_cache ${cache}`), run.stderr.includes(`env.LIBRARY_PATH ${library}`),
    run.stderr.includes('TOOL_DIR')], [1, 'undefined', true, true, false], run.stderr);
});

/** The `node_modules` holding the tsx this process was started with, and the repository it lies in. */
function startedTsx() {
  const imports = process.execArgv.flatMap((arg, index, all) => arg === '--import' ? [all[index + 1]!] : arg.startsWith('--import=') ? [arg.slice(9)] : []);
  const named = imports.find((specifier) => /(?:^|[/\\])tsx(?:$|[/\\])/u.test(specifier))!;
  const file = realpathSync(isAbsolute(named) ? named : createRequire(join(process.cwd(), 'resolve.cjs')).resolve(named));
  const modules = file.slice(0, file.lastIndexOf(`${sep}node_modules${sep}tsx${sep}`) + `${sep}node_modules`.length);
  let repository = modules;
  while (!existsSync(join(repository, 'pnpm-workspace.yaml'))) {
    assert.notEqual(dirname(repository), repository, 'tsx lies in a repository');
    repository = dirname(repository);
  }
  return { modules, repository };
}

test("with the repository inside the home, a child's variable naming a tool inside the repository passes, and one elsewhere in the home is refused", async (t) => {
  const fixture = await guardFixture(t, true, true);
  const bundled = join(fixture.copy, 'node_modules', '.bin', 'rg');
  const elsewhere = join(fixture.home, 'tools', 'rg');
  const run = await guarded(fixture, `import { spawnSync } from 'node:child_process';
spawnSync(process.execPath, ['-e', ''], { env: { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME,
  CURSOR_RIPGREP_PATH: ${JSON.stringify(bundled)}, OTHER_RIPGREP_PATH: ${JSON.stringify(elsewhere)} } });
`);

  assert.deepEqual([run.status, run.stderr.includes('env.CURSOR_RIPGREP_PATH'), run.stderr.includes(`env.OTHER_RIPGREP_PATH ${elsewhere}`)],
    [1, false, true], run.stderr);
});

test("the package's test command loads the guard before tsx, so tsx caches nothing in a TMPDIR inside the home", async (t) => {
  const fixture = await guardFixture(t);
  const inside = join(fixture.home, 'tmp');
  await mkdir(inside);
  const { scripts } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: { test: string } };
  const modules = [...scripts.test.matchAll(/--import (\S+)/gu)].map(([, imported]) => imported!);
  // The copy resolves tsx as a linked checkout of this repository does.
  const tsx = startedTsx();
  await symlink(tsx.modules, join(fixture.copy, 'node_modules'));
  await copyFile(join(tsx.repository, 'pnpm-workspace.yaml'), join(fixture.copy, 'pnpm-workspace.yaml'));
  for (const imported of modules) {
    if (imported.startsWith('.')) await copyFile(fileURLToPath(new URL(`../${imported}`, import.meta.url)), join(fixture.copy, imported));
  }
  const file = join(fixture.copy, 'probe.ts');
  await writeFile(file, "const value: string = 'compiled';\nprocess.stdout.write(value);\n");

  const child = spawnSync(process.execPath, [...modules.flatMap((imported) => ['--import', imported]), file], {
    cwd: fixture.copy, encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH ?? '', HOME: fixture.home, CODEX_HOME: join(fixture.home, '.codex'), TMPDIR: inside },
  });

  assert.deepEqual([child.status, child.stdout, await readdir(inside)], [0, 'compiled', []], child.stderr);
});

// ------------------------------------------------------------------------------------------------
//                Exact Exemptions
// ------------------------------------------------------------------------------------------------

/** A `bin` inside the home on `PATH`, holding a `codex` the guarded process runs and a `tool` it reads. */
async function homeBin(fixture: Fixture) {
  const bin = join(fixture.home, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'codex'), '#!/bin/sh\nexit 0\n');
  await chmod(join(bin, 'codex'), 0o755);
  await writeFile(join(bin, 'tool'), 'test-value-0000');
  const script = `import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
spawnSync('codex', [], { env: { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME } });
fs.readFileSync(${JSON.stringify(join(bin, 'tool'))});
`;
  return { bin, script, env: { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` } };
}

test('a PATH directory inside the home is never exempt: only the executable the tests run is', async (t) => {
  const fixture = await guardFixture(t);
  const { bin, script, env } = await homeBin(fixture);

  const run = await guarded(fixture, script, env);

  assert.deepEqual([run.status, run.stderr.includes(join(bin, 'tool')), run.stderr.includes(join(bin, 'codex'))], [1, true, false], run.stderr);
});

test('finding Codex on a PATH whose first directories inside the home lack it passes, and nothing else in them does', async (t) => {
  const fixture = await guardFixture(t);
  const { bin, env } = await homeBin(fixture);
  const empty = join(fixture.home, 'empty-bin');
  await mkdir(empty);
  const search = `import fs from 'node:fs';
import { join } from 'node:path';
for (const directory of process.env.PATH.split(${JSON.stringify(delimiter)})) {
  try { if (fs.statSync(join(directory, 'codex')).isFile()) { fs.accessSync(join(directory, 'codex'), fs.constants.X_OK); break; } } catch { /* not here */ }
}
`;
  const path = { PATH: `${empty}${delimiter}${env.PATH}` };
  const found = await guarded(fixture, search, path);
  const listed = await guarded(fixture, `${search}fs.readdirSync(${JSON.stringify(empty)});\n`, path);

  assert.deepEqual([found.status, found.touched], [0, false], found.stderr);
  assert.deepEqual([listed.status, listed.stderr.includes(`fs.readdirSync ${empty}`), listed.stderr.includes(join(bin, 'codex'))], [1, true, false], listed.stderr);
});

test('without a repository root the guard exempts nothing, the executable the tests run included', async (t) => {
  const fixture = await guardFixture(t, false);
  const { bin, script, env } = await homeBin(fixture);

  const run = await guarded(fixture, script, env);

  assert.deepEqual([run.status, run.stderr.includes(join(bin, 'tool')), run.stderr.includes(join(bin, 'codex'))], [1, true, true], run.stderr);
});

/** A copy whose `node_modules` resolves into another checkout inside the home, with that checkout's workspace. */
async function linkedCopy(t: test.TestContext, workspace: string) {
  const fixture = await guardFixture(t);
  const other = join(fixture.home, 'checkout');
  await mkdir(join(other, 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(other, 'pnpm-workspace.yaml'), workspace);
  await writeFile(join(other, 'node_modules', 'dep', 'package.json'), '{ "name": "dep", "main": "index.cjs" }\n');
  await writeFile(join(other, 'node_modules', 'dep', 'index.cjs'), "module.exports = 'loaded';\n");
  await symlink(join(other, 'node_modules'), join(fixture.copy, 'node_modules'));
  return guarded(fixture, `import { createRequire } from 'node:module';
import fs from 'node:fs';
fs.readFileSync(fs.realpathSync('node_modules/dep/index.cjs'));
process.stdout.write(createRequire(import.meta.url)('dep'));
`);
}

test('a copy whose node_modules resolves into another checkout of the repository loads its dependencies', async (t) => {
  const run = await linkedCopy(t, WORKSPACE);

  assert.deepEqual([run.status, run.stdout, run.touched], [0, 'loaded', false], run.stderr);
});

/** Looks for a platform package in the `node_modules` of every directory from the copy up, as an SDK's resolver does. */
const WALKS_UP = `import { createRequire } from 'node:module';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
for (let directory = process.cwd(); ; directory = dirname(directory)) {
  fs.existsSync(join(directory, 'node_modules', '@openai', 'codex-darwin-arm64', 'package.json'));
  if (dirname(directory) === directory) break;
}
try { createRequire(import.meta.url).resolve('@openai/codex-linux-x64'); } catch { /* no platform package installed */ }
`;

test("module resolution's lookups in the node_modules above the repository root pass, and nothing else above it does", async (t) => {
  const fixture = await guardFixture(t, true, true);
  const walked = await guarded(fixture, WALKS_UP);
  const above = await guarded(fixture, `${WALKS_UP}fs.existsSync(${JSON.stringify(join(fixture.home, 'work', 'notes.txt'))});\n`);

  assert.deepEqual([walked.status, walked.touched], [0, false], walked.stderr);
  assert.deepEqual([above.status, above.stderr.includes(join(fixture.home, 'work', 'notes.txt')), above.stderr.includes('node_modules')],
    [1, true, false], above.stderr);
});

test('a node_modules that resolves into a checkout of another repository is not exempt', async (t) => {
  const run = await linkedCopy(t, 'packages:\n  - "elsewhere/*"\n');

  assert.deepEqual([run.status, run.touched], [1, true], run.stderr);
});
