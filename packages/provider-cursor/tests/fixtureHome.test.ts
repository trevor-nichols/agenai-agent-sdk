// ------------------------------------------------------------------------------------------------
//                fixtureHome.test.ts - Cursor subprocess and fixture isolation
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fixtureEnvironmentPreload } from './support/fixtureEnvironment.mjs';
import { spawnFixtureProbe } from './support/fixtureFiles.mjs';
import { childFixtureEnvironment } from './support/isolatedHome.mjs';
import test from 'node:test';

test('Cursor fixture subprocesses verify their configuration home before loading the SDK', () => {
  const run = (env: NodeJS.ProcessEnv) => spawnFixtureProbe(process.execPath, [
    '--import', fixtureEnvironmentPreload, '--input-type=module', '--eval',
    'import { homedir } from "node:os"; console.log(homedir());',
  ], { env, encoding: 'utf8', timeout: 10_000 });
  const isolated = childFixtureEnvironment({
    XDG_DESKTOP_DIR: userInfo().homedir, XDG_DOWNLOAD_DIR: userInfo().homedir,
    ZDOTDIR: process.env.TMPDIR, BASH_ENV: process.env.TMPDIR, ENV: process.env.TMPDIR,
  });
  const success = run(isolated);
  assert.equal(success.status, 0, success.stderr);
  assert.equal(success.stdout.trim(), isolated.HOME);
  assert(!Object.hasOwn(isolated, 'XDG_DESKTOP_DIR'));
  assert(!Object.hasOwn(isolated, 'XDG_DOWNLOAD_DIR'));
  for (const key of ['ZDOTDIR', 'BASH_ENV', 'ENV']) assert(!Object.hasOwn(isolated, key), key);
  for (const variable of ['HOME', 'XDG_CONFIG_HOME', 'CURSOR_DATA_DIR'] as const) {
    const invalid: NodeJS.ProcessEnv = { ...isolated };
    delete invalid[variable];
    const refused = run(invalid);
    assert.equal(refused.status, 1, variable);
    assert.equal(refused.stdout, '', variable);
    assert.match(refused.stderr, /Cursor fixture must (?:resolve|isolate)/u, variable);
  }
});

test('Cursor fixture preloader denies real-home aliases from outside a repository', () => {
  const env = childFixtureEnvironment();
  const alias = join(env.HOME, 'account-alias');
  symlinkSync(userInfo().homedir, alias);
  const child = spawnSync(process.execPath, [
    '--import', fixtureEnvironmentPreload, '--input-type=module', '--eval',
    'import { statSync } from "node:fs"; console.log(statSync(process.argv[1]).isDirectory());', alias,
  ], { cwd: env.TMPDIR, env, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stdout || child.stderr);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /Cursor fixture cannot access the operating system account home/u);
});

test('the package test command checks TMPDIR before any preload can write to it', () => {
  const env: NodeJS.ProcessEnv = childFixtureEnvironment();
  delete env.AGEN_AI_CURSOR_FIXTURE_HOME;
  delete env.AGEN_AI_CHECK_CURSOR_FIXTURE_ENV;
  const account = realpathSync(env.TMPDIR!);
  const unsafe = join(account, 'unsafe-tmp');
  mkdirSync(unsafe);
  const provider = new URL('../', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('package.json', provider), 'utf8'));
  const [command, ...args] = (manifest.scripts.test as string).split(' --test ', 1)[0]!.split(' ');
  assert.equal(command, 'node');
  const accountMarker = `globalThis[Symbol.for('agenai.cursor.test.accountHome')] = ${JSON.stringify(account)};`;
  const child = spawnFixtureProbe(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(accountMarker)}`,
    ...args, '--eval', ''], { cwd: provider, env: { ...env, TMPDIR: unsafe }, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.deepEqual(readdirSync(unsafe), []);
  assert.match(child.stderr, /Cursor fixture TMPDIR must be outside/u);
});

test('the home guard allows ancestor Node package lookups and refuses neighboring paths and writes', () => {
  const env = childFixtureEnvironment();
  const account = join(realpathSync(env.TMPDIR), 'account');
  const parent = join(account, 'worktrees');
  const repository = join(parent, 'agenai');
  const markers = join(repository, 'packages/ai/provider-cursor');
  const dependency = join(parent, 'node_modules/fixture-platform');
  const entry = join(dependency, 'index.cjs');
  const outside = join(parent, 'account-file.txt');
  const link = join(dependency, 'account-alias');
  const bundledTool = join(repository, 'node_modules/fixture-sdk/bin/rg');
  mkdirSync(markers, { recursive: true });
  mkdirSync(dependency, { recursive: true });
  mkdirSync(dirname(bundledTool), { recursive: true });
  writeFileSync(join(repository, 'pnpm-workspace.yaml'), 'packages: []\n');
  writeFileSync(join(repository, 'tsconfig.base.json'), '{}');
  writeFileSync(join(markers, 'package.json'), '{"name":"@agen-ai/provider-cursor"}');
  writeFileSync(join(dependency, 'package.json'), '{"name":"fixture-platform","main":"index.cjs"}');
  writeFileSync(entry, 'module.exports = "fixture-platform";');
  writeFileSync(outside, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(bundledTool, '#!/bin/sh\nprintf bundled-tool\n', { mode: 0o700 });
  symlinkSync(outside, link);

  const guard = new URL('./support/fixtureFiles.mjs', import.meta.url).href;
  const run = (body: string) => spawnSync(process.execPath, [
    '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { spawn, spawnSync } from 'node:child_process';
      import { once } from 'node:events';
      import fs from 'node:fs';
      import { createRequire } from 'node:module';
      import { basename, dirname, join } from 'node:path';
      import { guardFixtureFiles } from ${JSON.stringify(guard)};
      const [account, entry, outside, link, bundledTool] = process.argv.slice(1);
      guardFixtureFiles(account);
      ${body}
    `, account, entry, outside, link, bundledTool,
  ], { cwd: repository, env, encoding: 'utf8', timeout: 10_000 });

  const admitted = run(`
    const require = createRequire(join(process.cwd(), 'fixture.cjs'));
    const found = require.resolve.paths('fixture-platform').map((path) => join(path, 'fixture-platform/index.cjs'))
      .find((path) => fs.existsSync(path));
    assert.equal(found, entry);
    assert.equal(await fs.promises.readFile(found, 'utf8'), 'module.exports = "fixture-platform";');
    assert.equal(require('fixture-platform'), 'fixture-platform');
    assert.equal((await import('fixture-platform')).default, 'fixture-platform');
  `);
  assert.ifError(admitted.error);
  assert.equal(admitted.status, 0, admitted.stderr);
  const runTool = (tool: 'bundledTool' | 'outside' | 'link') => run(`
    const env = { ...process.env, CURSOR_RIPGREP_PATH: ${tool}, PATH: dirname(bundledTool) + ':/usr/bin:/bin' };
    const shell = spawn('/bin/sh', ['-c', 'command -v rg >/dev/null && "$CURSOR_RIPGREP_PATH"'], { env, stdio: 'inherit' });
    const [status] = await once(shell, 'exit');
    process.exitCode = status ?? 1;
  `);
  const bundled = runTool('bundledTool');
  assert.ifError(bundled.error);
  assert.equal(bundled.status, 0, bundled.stderr);
  assert.equal(bundled.stdout, 'bundled-tool');
  for (const path of ['outside', 'link'] as const) {
    const refused = runTool(path);
    assert.ifError(refused.error);
    assert.equal(refused.status, 1, path);
    assert.match(refused.stderr, /Cursor fixture child has a configuration path in the account home/u, path);
  }
  for (const body of [
    'fs.readFileSync(outside)',
    'fs.readFileSync(link)',
    'fs.writeFileSync(entry, "updated")',
    'fs.accessSync(entry, fs.constants.W_OK)',
    'fs.openSync(entry, "r+")',
    'fs.createReadStream(entry, { flags: "w" })',
    'fs.readFileSync(entry, { flag: "w" })',
    'spawnSync(basename(outside), { env: { ...process.env, PATH: dirname(outside) } })',
  ]) {
    const refused = run(body);
    assert.ifError(refused.error);
    assert.equal(refused.status, 1, body);
    assert.match(refused.stderr, /Cursor fixture cannot access the operating system account home/u, body);
  }
});

test('the home guard admits an archive linked to a matching Git checkout', () => {
  const env = childFixtureEnvironment();
  const area = realpathSync(env.TMPDIR);
  const account = join(area, 'account');
  const source = join(area, 'archive');
  const inside = join(account, 'archive');
  const linked = join(account, 'linked');
  for (const root of [source, inside, linked]) {
    mkdirSync(join(root, 'packages/ai/provider-cursor'), { recursive: true });
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
    writeFileSync(join(root, 'tsconfig.base.json'), '{}');
    writeFileSync(join(root, 'packages/ai/provider-cursor/package.json'), '{"name":"@agen-ai/provider-cursor"}');
    writeFileSync(join(root, 'package.json'), '{"name":"fixture-workspace"}');
  }
  mkdirSync(join(linked, 'node_modules'));
  symlinkSync(join(linked, 'node_modules'), join(source, 'node_modules'));
  symlinkSync(join(linked, 'node_modules'), join(inside, 'node_modules'));
  const guard = new URL('./support/fixtureFiles.mjs', import.meta.url).href;
  const run = (cwd = source) => spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { readFileSync } from 'node:fs';
    import { guardFixtureFiles } from ${JSON.stringify(guard)};
    guardFixtureFiles(process.argv[1]);
    console.log(readFileSync(process.argv[2], 'utf8').trim());
  `, account, join(linked, 'pnpm-workspace.yaml')], { cwd, env, encoding: 'utf8', timeout: 10_000 });
  const assertRefusal = (cwd?: string) => {
    const refused = run(cwd);
    assert.ifError(refused.error);
    assert.equal(refused.status, 1, refused.stdout || refused.stderr);
    assert.match(refused.stderr, /Cursor fixture cannot access the operating system account home/u);
  };
  assertRefusal();
  const git = spawnSync('git', ['init', '--quiet', '--template='], { cwd: linked, env, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(git.error);
  assert.equal(git.status, 0, git.stderr);
  writeFileSync(join(linked, 'package.json'), '{"name":"unrelated-workspace"}');
  assertRefusal();
  writeFileSync(join(linked, 'package.json'), '{"name":"fixture-workspace"}');
  writeFileSync(join(linked, 'pnpm-workspace.yaml'), 'packages: [unrelated]\n');
  assertRefusal();
  writeFileSync(join(linked, 'pnpm-workspace.yaml'), 'packages: []\n');

  assertRefusal(inside);
  assert(!existsSync(join(source, '.git')));
  const admitted = run();
  assert.ifError(admitted.error);
  assert.equal(admitted.status, 0, admitted.stderr);
  assert.equal(admitted.stdout.trim(), 'packages: []');
});

test('subprocesses cannot search the account home through PATH', () => {
  const env = childFixtureEnvironment();
  const account = join(realpathSync(env.TMPDIR), 'account');
  const bin = join(account, 'bin');
  const alias = join(env.TMPDIR, 'shell-bin-alias');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'fixture-home-tool'), '#!/bin/sh\nprintf forbidden\n', { mode: 0o700 });
  symlinkSync(bin, alias);
  const guard = new URL('./support/fixtureFiles.mjs', import.meta.url).href;
  const run = (body: string, searchPath = alias) => spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { exec, execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
    import { once } from 'node:events';
    import { guardFixtureFiles } from ${JSON.stringify(guard)};
    guardFixtureFiles(process.argv[1]);
    const env = { ...process.env, PATH: process.argv[2] + ':/usr/bin:/bin' };
    ${body}
  `, account, searchPath], { env, encoding: 'utf8', timeout: 10_000 });
  const approved = run('process.stdout.write(execSync("printf allowed", { env: process.env }))');
  assert.ifError(approved.error);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(approved.stdout, 'allowed');
  const launcher = 'spawnSync("/usr/bin/env", ["fixture-home-tool"], { env })';
  for (const [body, path] of [
    'spawnSync("fixture-home-tool", { shell: true, env })',
    'execFileSync("fixture-home-tool", [], { shell: "/bin/sh", env })',
    'execSync("fixture-home-tool", { env })',
    'await once(spawn("fixture-home-tool", { shell: true, env }), "close")',
    'await once(exec("fixture-home-tool", { env }), "close")',
    'spawnSync("/bin/sh", ["-c", "fixture-home-tool"], { env })',
    launcher,
    'await once(spawn("/usr/bin/env", ["fixture-home-tool"], { env }), "close")',
  ].map((body) => [body, alias] as const).concat([[launcher, alias + '/../bin']])) {
    const refused = run(body, path);
    assert.ifError(refused.error);
    assert.equal(refused.status, 1, body);
    assert.match(refused.stderr, /Cursor fixture cannot access the operating system account home/u, body);
  }
});

test('subprocesses refuse absolute environment paths and path lists into the account home', () => {
  const env = childFixtureEnvironment();
  const account = join(realpathSync(env.TMPDIR), 'account');
  const startup = join(account, 'fixture-init');
  const alias = join(env.TMPDIR, 'startup-alias');
  mkdirSync(account);
  writeFileSync(startup, 'printf forbidden\n');
  symlinkSync(account, alias);
  const guard = new URL('./support/fixtureFiles.mjs', import.meta.url).href;
  const run = (variable: string, value: string) => spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import { execFileSync } from 'node:child_process';
    import { guardFixtureFiles } from ${JSON.stringify(guard)};
    const [account, variable, value] = process.argv.slice(1);
    guardFixtureFiles(account);
    const env = { ...process.env, [variable]: value };
    process.stdout.write(execFileSync('/bin/bash', ['-c', 'printf allowed'], { env }));
  `, account, variable, value], { env, encoding: 'utf8', timeout: 10_000 });
  const approved = run('FIXTURE_PATHS', `${env.HOME}:${env.TMPDIR}`);
  assert.ifError(approved.error);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(approved.stdout, 'allowed');
  const longPathList = Array.from({ length: 64 }, (_, index) => join(env.HOME, 'fixture-directory-'.padEnd(64, 'x') + index)).join(':');
  assert(longPathList.length > 4096);
  const inherited: NodeJS.ProcessEnv = childFixtureEnvironment({ FIXTURE_PATHS: longPathList });
  assert.equal(inherited.FIXTURE_PATHS, longPathList);
  const longList = run('FIXTURE_PATHS', longPathList);
  assert.ifError(longList.error);
  assert.equal(longList.status, 0, longList.stderr);
  assert.equal(longList.stdout, 'allowed');
  for (const [variable, value] of [
    ['BASH_ENV', startup], ['ZDOTDIR', alias], ['FPATH', `${env.HOME}:${alias}`],
    ['FIXTURE_PATHS', `${env.TMPDIR}:${startup}`], ['FIXTURE_PATHS', `${longPathList}:${startup}`],
  ] as const) {
    const refused = run(variable, value);
    assert.ifError(refused.error);
    assert.equal(refused.status, 1, variable);
    assert.equal(refused.stdout, '', variable);
    assert.match(refused.stderr, /Cursor fixture child has a configuration path in the account home/u, variable);
  }
});

test('an inherited path past a directory the process cannot search is judged by where it leads, through a link or spelled out', (t) => {
  const env = childFixtureEnvironment();
  const area = realpathSync(env.TMPDIR);
  const guard = new URL('./support/fixtureFiles.mjs', import.meta.url).href;
  const deniedPreload = new URL('./support/deniedDirectories.mjs', import.meta.url).href;
  const layout = (root: string) => {
    const account = join(root, 'account'), closed = join(account, 'private'), other = join(root, 'other-account'), out = join(root, 'out');
    for (const directory of [join(closed, 'Modules'), join(other, 'Modules'), out]) mkdirSync(directory, { recursive: true });
    symlinkSync('../account/private/Modules', join(out, 'alias'));
    symlinkSync(join(closed, 'Modules'), join(out, 'name:part'));
    return { root, account, closed, other, kept: [`${join(other, 'Modules')}:${area}`],
      refused: [join(closed, 'Modules'), join(out, 'alias'), join(out, 'name:part'), `${join(other, 'Modules')}:${join(closed, 'Modules')}`] };
  };
  // The inherited-variable filter, with `account` as the account home, and a guarded child's refusal.
  const verdicts = (place: ReturnType<typeof layout>, denied: readonly string[], value: string) => {
    const marker = `globalThis[Symbol.for('agenai.cursor.test.accountHome')] = ${JSON.stringify(place.account)};`;
    const preloads = denied.length > 0 ? ['--import', deniedPreload] : [];
    const childEnv = denied.length > 0 ? { ...env, AGEN_AI_CURSOR_DENIED_DIRECTORIES: JSON.stringify(denied) } : env;
    const filter = spawnFixtureProbe(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(marker)}`, ...preloads,
      '--input-type=module', '--eval', `
      const { fixtureEnvironment } = await import(${JSON.stringify(fixtureEnvironmentPreload)});
      const [home, value] = process.argv.slice(1);
      process.stdout.write(String(Object.hasOwn(fixtureEnvironment(home, process.env.TMPDIR, { FIXTURE_MODULES: value }), 'FIXTURE_MODULES')));
    `, join(place.root, 'filter-home'), value], { env: childEnv, encoding: 'utf8', timeout: 10_000 });
    const child = spawnSync(process.execPath, [...preloads, '--input-type=module', '--eval', `
      import { execFileSync } from 'node:child_process';
      import { guardFixtureFiles } from ${JSON.stringify(guard)};
      const [account, value] = process.argv.slice(1);
      guardFixtureFiles(account);
      process.stdout.write(execFileSync('/bin/bash', ['-c', 'printf allowed'], { env: { ...process.env, FIXTURE_MODULES: value } }));
    `, place.account, value], { env: childEnv, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(filter.error);
    assert.ifError(child.error);
    assert.equal(filter.status, 0, filter.stderr);
    return { kept: filter.stdout === 'true', child };
  };
  const real = layout(join(area, 'real'));
  const synthetic = layout(join(area, 'synthetic'));
  chmodSync(real.closed, 0o000);
  chmodSync(real.other, 0o000);
  try {
    let denial: string | undefined;
    try { realpathSync(join(real.other, 'Modules')); } catch (error) { denial = (error as NodeJS.ErrnoException).code; }
    assert(denial === 'EACCES' || process.getuid?.() === 0, `mode 000 must deny an unprivileged process: ${denial}`);
    if (denial !== 'EACCES') t.diagnostic('this process bypasses directory permissions; the synthetic layout carries the denied cases');
    for (const [place, denied] of [[real, []], [synthetic, [synthetic.closed, synthetic.other]]] as const) {
      for (const value of place.kept) {
        const { kept, child } = verdicts(place, denied, value);
        assert.deepEqual([kept, child.status, child.stdout], [true, 0, 'allowed'], `${value}\n${child.stderr}`);
      }
      for (const value of place.refused) {
        const { kept, child } = verdicts(place, denied, value);
        assert.deepEqual([kept, child.status, child.stdout], [false, 1, ''], value);
        assert.match(child.stderr, /Cursor fixture child has a configuration path in the account home/u, value);
      }
    }
  } finally {
    chmodSync(real.closed, 0o700);
    chmodSync(real.other, 0o700);
  }
});
