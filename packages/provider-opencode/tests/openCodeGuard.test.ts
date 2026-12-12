// ------------------------------------------------------------------------------------------------
//                openCodeGuard.test.ts - No test or runner starts the installed OpenCode outside the home guard (item 12)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { delimiter, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkg = fileURLToPath(new URL('..', import.meta.url));
const GUARD = './tests/support/isolatedHome.mjs';
const OWNER = 'tests/live/opencodeOwnerAccount.live.test.ts';
const NAMES = String.raw`AGEN_AI_OPENCODE_(?:BINARY|TRACE_BINARY)`;
/**
 * What hands test code an installed OpenCode it may start: the binary variables in any form (`.NAME`, `['NAME']`, a
 * destructured `NAME`, the name as a whole string), the live settings, the provider's own lookup, and a bare `opencode`
 * that `PATH` resolves, as a fallback, a binary or command option (`probeOpenCodeVersion({ binaryPath: 'opencode' })`,
 * `startOpenCodeProcess({ command: 'opencode' })`) or a process API's executable.
 */
const SOURCES = new RegExp(String.raw`\.\s*${NAMES}\b|(['"\x60])${NAMES}\1|[{,]\s*${NAMES}\s*[:,}=]|readLiveSmokeSettings\(|resolveOpenCodeBinaryPath\(`
  + String.raw`|\?\?\s*(['"\x60])opencode\2|\b(?:binaryPath|command|executable|file)\s*:\s*(['"\x60])opencode\3`
  + String.raw`|\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\(\s*(['"\x60])opencode\b`, 'u');
/** The provider's driver factories, as code (not an export's name): an instance spawning OpenCode with no `binaryPath` runs the first `opencode` on PATH. */
const DRIVERS = /(?<!['"\x60])\bcreateOpenCode(?:Provider)?Driver\b(?!['"\x60])/u;
const OWNER_OPT_OUT = /^\s*allowOpenCodeInOwnerHome\(import\.meta\.url\);/mu;

const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory()
  ? sources(join(directory, entry.name)) : /\.(?:ts|mjs|js)$/u.test(entry.name) ? [relative(pkg, join(directory, entry.name))] : []));
/**
 * Each test command a script runs without the guard first, every command a shell would run counted (`&&`, `||`, `;`, `|`,
 * a background `&` but no redirection's, a new line), and a test file run directly as well as through a test runner.
 */
const unguardedCommands = (scripts: Readonly<Record<string, string>>) => Object.entries(scripts).flatMap(([name, script]) => script
  .split(/&&|\|\||[;|\n]|(?<![<>])&(?!>)/u).map((command) => command.trim())
  .filter((command) => /(?:^|\s)--test(?:[\s=]|$)|^(?:\S*\/)?(?:vitest|jest|mocha)\b|\.test\.[cm]?[jt]s(?:\s|$)/u.test(command)
    && !command.startsWith(`node --import ${GUARD} `)).map((command) => [name, command]));

test('every test command each package script runs loads the home guard first, but the owner\'s-account live test, which runs that test alone', () => {
  const scripts = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).scripts as Readonly<Record<string, string>>;
  assert.deepEqual(unguardedCommands(scripts), [['test:live:owner', `node --import tsx --test ${OWNER}`]]);
  // Review 20's shapes: a guarded start chained to an unguarded run, and tsx as the runner.
  assert.deepEqual(unguardedCommands({ chained: `node --import ${GUARD} --import tsx --test a.test.ts && node --import tsx --test b.test.ts`,
    runner: 'tsx --test tests/*.test.ts', guarded: `node --import ${GUARD} --import tsx --test a.test.ts; node --import ${GUARD} --import tsx --test b.test.ts` }),
  [['chained', 'node --import tsx --test b.test.ts'], ['runner', 'tsx --test tests/*.test.ts']]);
  // Review 21's: a background `&`, a new line, and a test file run with no test runner; a redirection is no command.
  assert.deepEqual(unguardedCommands({ background: `node --import ${GUARD} --import tsx --test a.test.ts & node --import tsx --test b.test.ts`,
    lines: `node --import ${GUARD} --import tsx --test a.test.ts\nnode --import tsx --test c.test.ts`, direct: 'node --import tsx tests/x.test.ts',
    redirected: `node --import ${GUARD} --import tsx --test a.test.ts 2>&1 >log &>all` }),
  [['background', 'node --import tsx --test b.test.ts'], ['lines', 'node --import tsx --test c.test.ts'], ['direct', 'node --import tsx tests/x.test.ts']]);
});

test('the scan finds test code reaching an installed OpenCode, by every shape it knows, only in what checks the guard first; the owner\'s '
  + 'test alone opts out, and says so', () => {
  const files = sources(join(pkg, 'tests')).filter((file) => !['tests/openCodeGuard.test.ts', 'tests/support/isolatedHome.mjs'].includes(file));
  const read = (file: string) => readFileSync(join(pkg, file), 'utf8');
  // The guard's own test names the binary variables only to check its exemptions, in guarded children touching absent paths.
  const reaching = files.filter((file) => file !== 'tests/isolatedHomeGuard.test.ts' && SOURCES.test(read(file)));
  assert.deepEqual(reaching.sort(), [OWNER, 'tests/live/support.ts', 'tests/support/openCodeTrace.ts', 'tests/support/signInVariables.ts']);
  // A driver test code creates comes from the wrapper that checks the guard when no binary is named.
  assert.deepEqual(files.filter((file) => DRIVERS.test(read(file))), ['tests/support/openCodeDriver.ts']);
  for (const file of [...reaching.filter((reached) => reached !== OWNER), 'tests/support/openCodeDriver.ts']) assert.match(read(file), /assertOpenCodeGuarded\(/u, file);
  assert.deepEqual(files.filter((file) => /allowOpenCodeInOwnerHome\(/u.test(read(file)) && file !== 'tests/support/openCodeGuard.ts'), [OWNER]);
  assert.match(read(OWNER), OWNER_OPT_OUT);
  for (const shape of ["process.env['AGEN_AI_OPENCODE_BINARY']", 'process.env?.AGEN_AI_OPENCODE_TRACE_BINARY', 'const { AGEN_AI_OPENCODE_BINARY: binary } = process.env',
    'Reflect.get(process.env, "AGEN_AI_OPENCODE_TRACE_BINARY")', 'resolveOpenCodeBinaryPath({ env })',
    // Review 21's: a bare `opencode` that PATH resolves, through the provider's version probe and process starter, or Node's own.
    "probeOpenCodeVersion({ binaryPath: 'opencode', env })", 'startOpenCodeProcess({ command: "opencode", args: [] })', "execFileSync('opencode', ['--version'])",
    'binary ?? `opencode`']) assert.ok(SOURCES.test(shape), shape);
  for (const ordinary of ["skip: 'no installed OpenCode named by AGEN_AI_OPENCODE_BINARY'", "command: 'scripted-opencode'", "providerKey: 'opencode'"]) {
    assert.equal(SOURCES.test(ordinary), false, ordinary);
  }
});

const REFUSED = /would start the installed OpenCode in this process's own home/u;
const from = (module: string) => JSON.stringify(join(pkg, module));

/**
 * A throwaway root holding a fake `opencode`, first on `PATH` and named by both binary variables, that records the HOME
 * it starts in, and a runner without the guard: a nested `node --test` given this run's NODE_TEST_CONTEXT would report
 * to it instead of exiting with its own status.
 */
function unguarded() {
  const root = mkdtempSync(join(tmpdir(), 'agen-ai-opencode-unguarded-'));
  const started = join(root, 'started');
  const fake = join(root, 'opencode');
  writeFileSync(fake, `#!/bin/sh\nprintf '%s\\n' "$HOME" >> '${started}'\n`);
  chmodSync(fake, 0o755);
  const { NODE_TEST_CONTEXT: _context, ...inherited } = process.env;
  const env = { ...inherited, AGEN_AI_OPENCODE_BINARY: fake, AGEN_AI_OPENCODE_TRACE_BINARY: fake, PATH: `${root}${delimiter}${inherited.PATH ?? ''}` };
  const run = (args: readonly string[], home?: string, extra: Readonly<Record<string, string>> = {}) => spawnSync(process.execPath, args, { cwd: pkg,
    env: { ...env, ...(home ? { HOME: home } : {}), ...extra }, encoding: 'utf8', timeout: 120_000 });
  return { root, started, run, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

test('a runner without the guard is refused before it starts OpenCode, and under the guard OpenCode starts in a throwaway home', () => {
  const { root, started, run, dispose } = unguarded();
  try {
    // A test that starts `opencode serve`, and one that reads the installed binary, run as a mutation or ad hoc runner might
    // run them, without the guard: a fake HOME too, since the guard's own mark decides, not where HOME points.
    mkdirSync(join(root, 'home'));
    for (const [file, home] of [['tests/configurationDifferential.test.ts', undefined], ['tests/ambientCredentials.test.ts', join(root, 'home')]] as const) {
      const refused = run(['--import', 'tsx', '--test', file], home);
      assert.notEqual(refused.status, 0, file);
      assert.match(refused.stdout + refused.stderr, REFUSED, file);
    }
    assert.equal(existsSync(started), false, 'the installed OpenCode was never started');
    const start = `import { execFileSync } from 'node:child_process'; import { installedOpenCode } from ${from('tests/support/signInVariables.ts')};`
      + ' execFileSync(installedOpenCode(), ["--version"]);';
    const driver = (configuration: string) => `import { openCodeTestDriver } from ${from('tests/support/openCodeDriver.ts')};`
      + ` await openCodeTestDriver().materialize({ providerKey: 'opencode', instanceId: 'probe', driverConfiguration: ${configuration} });`;
    // Every other way test code is handed an installed OpenCode: the trace's, a live test's instance or own server, and a
    // driver spawning OpenCode with no binary named or a blank one (review 20), which runs the fake first on PATH.
    const starters = [start, `import { openCodeTraceBinary } from ${from('tests/support/openCodeTrace.ts')}; openCodeTraceBinary();`,
      `import { openInstance } from ${from('tests/live/support.ts')}; await openInstance({ binaryPath: process.env.AGEN_AI_OPENCODE_BINARY });`,
      `import { startOwnServer } from ${from('tests/live/support.ts')}; await startOwnServer({ cwd: process.cwd(), env: { HOME: process.env.HOME } });`,
      driver('{}'), driver("{ binaryPath: '  ', server: { kind: 'spawn' } }")];
    for (const code of starters) {
      const refused = run(['--import', 'tsx', '--input-type=module', '-e', code]);
      assert.notEqual(refused.status, 0, code);
      assert.match(refused.stderr, REFUSED, code);
    }
    assert.equal(existsSync(started), false);
    assert.equal(run(['--import', GUARD, '--import', 'tsx', '--input-type=module', '-e', start]).status, 0, 'started under the guard');
    const home = readFileSync(started, 'utf8').trim();
    assert.ok(home !== '' && home !== userInfo().homedir && !home.startsWith(`${userInfo().homedir}/`), `started in ${home}`);
  } finally {
    dispose();
  }
});

test('review 20: the owner\'s opt-out holds only while its test is the process\'s only file; a file run beside it in one process '
  + '(--test-isolation=none) is refused', () => {
  const { root, started, run, dispose } = unguarded();
  try {
    const [owner, probe] = [join(root, 'owner.test.ts'), join(root, 'probe.test.ts')];
    writeFileSync(owner, `import test from 'node:test'; import { allowOpenCodeInOwnerHome } from ${from('tests/support/openCodeGuard.ts')};`
      + ` import { installedOpenCode } from ${from('tests/support/signInVariables.ts')};\nallowOpenCodeInOwnerHome(import.meta.url);\n`
      + "test('owner', () => { installedOpenCode(); });\n");
    writeFileSync(probe, `import test from 'node:test'; import { execFileSync } from 'node:child_process';`
      + ` import { installedOpenCode } from ${from('tests/support/signInVariables.ts')};\ntest('probe', () => { execFileSync(installedOpenCode()!, ['--version']); });\n`);
    // Node 22 names the option `--experimental-test-isolation`.
    const isolation = Number(process.versions.node.split('.')[0]) >= 23 ? '--test-isolation=none' : '--experimental-test-isolation=none';
    const together = run(['--import', 'tsx', '--test', isolation, owner, probe]);
    assert.notEqual(together.status, 0);
    assert.match(together.stdout + together.stderr, REFUSED);
    assert.equal(existsSync(started), false, 'the probe never started OpenCode');
    const alone = run(['--import', 'tsx', '--test', owner]);
    assert.equal(alone.status, 0, alone.stdout + alone.stderr);
  } finally {
    dispose();
  }
});

test('review 21: the owner\'s opt-out holds only while tsx is the process\'s only preload: a module required or imported before the owner\'s '
  + 'file (--test-isolation=none), as an option or through NODE_OPTIONS, is refused', () => {
  const { root, started, run, dispose } = unguarded();
  try {
    const owner = join(root, 'owner.test.ts');
    writeFileSync(owner, `import test from 'node:test'; import { allowOpenCodeInOwnerHome } from ${from('tests/support/openCodeGuard.ts')};`
      + `\nallowOpenCodeInOwnerHome(import.meta.url);\ntest('owner', () => {});\n`);
    // A preloaded test that claims the owner's opt-out with the owner's URL, the owner's file being the process's only
    // file, then starts what the binary variable names.
    const probe = join(root, 'probe.cjs');
    const url = (module: string) => JSON.stringify(pathToFileURL(join(pkg, module)).href);
    writeFileSync(probe, "const test = require('node:test');\ntest('probe', async () => {"
      + ` const { allowOpenCodeInOwnerHome } = await import(${url('tests/support/openCodeGuard.ts')});`
      + ` const { installedOpenCode } = await import(${url('tests/support/signInVariables.ts')});`
      + ` allowOpenCodeInOwnerHome(${JSON.stringify(pathToFileURL(owner).href)});`
      + " require('node:child_process').execFileSync(installedOpenCode(), ['--version']); });\n");
    const isolation = Number(process.versions.node.split('.')[0]) >= 23 ? '--test-isolation=none' : '--experimental-test-isolation=none';
    for (const [args, extra] of [[['--import', 'tsx', '--require', probe, '--test', isolation, owner], {}],
      [['--import', 'tsx', `--import=${pathToFileURL(probe).href}`, '--test', isolation, owner], {}],
      [['--import', 'tsx', '--test', isolation, owner], { NODE_OPTIONS: `--require ${probe}` }]] as const) {
      const preloaded = run(args, undefined, extra);
      assert.notEqual(preloaded.status, 0, args.join(' '));
      assert.match(preloaded.stdout + preloaded.stderr, REFUSED, args.join(' '));
      assert.equal(existsSync(started), false, `the preload never started OpenCode: ${args.join(' ')} ${JSON.stringify(extra)}`);
    }
  } finally {
    dispose();
  }
});
