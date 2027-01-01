// ------------------------------------------------------------------------------------------------
//                controlledLaunch.test.ts - Installed Grok launch choices and source fences
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync,
  readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ControlError } from '@agen-ai/provider-kit';
import { readGrokBuildControlLaunch } from '../src/node/controls/launch.js';
import { createGrokBuildLaunch } from '../src/node/launch.js';
import type { GrokBuildNativeRuntimeOptions } from '../src/node/nativeContracts.js';
import { grokBuildControlVersion, grokBuildVersionFromVersionOutput } from '../src/node/version.js';
import { launchHelp, launchOptions, permissionModes } from './support/controlledLaunchOptions.js';
import { testApprovedGrokSettings } from './support/controlledSettings.js';

const version = 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]';

function fixture(t: TestContext, output: { version?: string; help?: string; agent?: string; isolated?: boolean } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-launch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const grokHome = join(home, '.grok');
  const cwd = join(root, 'work');
  mkdirSync(grokHome, { recursive: true, mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  const binaryPath = join(root, 'grok');
  writeFileSync(binaryPath, `#!/bin/sh
[ -z "$XAI_API_KEY" ] || exit 8
echo "$*" >> "$HOME/calls"
${output.isolated ? '[ "$1" = "--no-auto-update" ] || exit 7; shift' : ''}
case "$*" in
  --version) echo '${output.version ?? version}' ;;
  --help) echo '${output.help ?? launchHelp}' ;;
  'agent --help') echo '${output.agent ?? '   --no-leader'}' ;;
  *) exit 9 ;;
esac
`, { mode: 0o700 });
  const probeEnv = { HOME: home, GROK_HOME: grokHome };
  let active = 0;
  let expired = false;
  const controller = new AbortController();
  const native: GrokBuildNativeRuntimeOptions = {
    binaryPath, env: probeEnv, authMode: 'harness_login', clientInfo: { name: 'app', version: '1' },
    acquireCapacity() {
      assert.equal(++active, 1);
      return { release() { assert.equal(--active, 0); } };
    },
  };
  t.after(() => assert.equal(active, 0));
  return {
    input: { native, cwd, signal: controller.signal, probeEnv, check() { assert.equal(expired, false); } },
    binaryPath, grokHome, calls: () => readFileSync(join(home, 'calls'), 'utf8'),
    expire() { expired = true; controller.abort(); },
  };
}

const refused = (code: string) => (error: unknown) => error instanceof ControlError && error.reason.code === code;

testApprovedGrokSettings(fixture);

test('sandbox eligibility rejects competing sources at discovery and respects a narrowed installed list', async t => {
  const sandbox = { profile: 'strict', verify: () => null } as const;
  const { input, grokHome } = fixture(t);
  writeFileSync(join(grokHome, 'sandbox.toml'), '[profiles]');
  await assert.rejects(readGrokBuildControlLaunch({ ...input, sandbox }), (error: unknown) =>
    error instanceof ControlError && error.reason.phase === 'discover' && error.reason.field === 'sandboxProfile');
  const limited = fixture(t, { help: '  --sandbox <PROFILE>\n      [possible values: workspace, read-only]' });
  await assert.rejects(readGrokBuildControlLaunch({ ...limited.input, sandbox }), refused('unsupported'));
});

function isolated(t: TestContext, output?: { help?: string; agent?: string }) {
  const sample = fixture(t, { ...output, isolated: true });
  const { input, grokHome } = sample;
  const home = input.probeEnv.HOME;
  function roots(cwd = input.cwd, HOME = home, GROK_HOME = grokHome) {
    const env = { HOME, GROK_HOME };
    return { ...input, cwd, native: { ...input.native, env }, probeEnv: env, noAutoUpdate: true as const };
  }
  return { ...sample, home, roots };
}

test('approved isolated probes use the root switch exactly once even when hidden from help', async t => {
  for (const help of [launchHelp, launchHelp + '\n  --no-auto-update', 'Options:\n  --help\nExamples:\n  --no-auto-update']) {
    const { calls, roots } = isolated(t, { help });
    const launch = await readGrokBuildControlLaunch(roots());
    assert.equal(launch.noAutoUpdate, true);
    assert.equal(calls(), '--no-auto-update --version\n--no-auto-update --help\n--no-auto-update agent --help\n');
    launch.check();
  }
  const { input, calls } = fixture(t);
  await assert.rejects(readGrokBuildControlLaunch({ ...input, noAutoUpdate: true }), refused('unavailable'));
  assert.equal(calls(), '--no-auto-update --version\n');
});

test('a malformed inventory or a visible conflict cannot count as a hidden switch', async t => {
  for (const output of [
    { help: 'no usable options' }, { help: 'Options:\n  --help\nOptions:\n  --no-auto-update' },
    { help: '--no-auto-update <BOOL>' }, { help: '--no-auto-update\n  [possible values: true, false]' },
    { help: '--no-auto-update\n--no-auto-update' },
    { help: '  -a, --no-auto-update <VALUE>\n      --no-auto-update' },
    { help: '  --help\n     --no-auto-update <VALUE>' },
    { agent: '  --no-leader\n  --no-auto-update=<VALUE>' },
  ]) {
    const { roots } = isolated(t, output);
    await assert.rejects(readGrokBuildControlLaunch(roots()), (error: unknown) =>
      error instanceof ControlError && error.reason.code === 'unsupported' && error.reason.field === 'noAutoUpdate');
  }
});

test('an isolated probe requires distinct private roots, including the fallback Grok home', async t => {
  const { input, home, grokHome, roots } = isolated(t);
  const workspace = input.cwd;
  const separate = workspace + '-profile';
  const nested = join(home, 'workspace');
  const inside = join(grokHome, 'child');
  const child = join(workspace, 'child');
  for (const path of [separate, nested, inside, child]) mkdirSync(path, { mode: 0o700 });
  for (const candidate of [
    roots(home), roots(workspace, home, home), roots(workspace, workspace, separate),
    roots(workspace, child, separate), roots(workspace, home, child), roots(inside),
    roots(inside, home, separate), roots(grokHome, home, separate), roots(nested, home, nested),
    roots(realpathSync.native(tmpdir())),
  ]) await assert.rejects(readGrokBuildControlLaunch(candidate), ControlError);
  assert.equal(existsSync(join(home, 'calls')), false);
  for (const candidate of [roots(nested), roots(nested, home, separate), roots(workspace, home, separate)]) {
    (await readGrokBuildControlLaunch(candidate)).check();
  }
  await assert.rejects(readGrokBuildControlLaunch({
    ...roots(nested), approvedSettings: { profile: { autoCompactThresholdPercent: 65 } },
  }), ControlError);
  assert.equal(existsSync(join(grokHome, 'config.toml')), false);
  const launch = await readGrokBuildControlLaunch(roots(workspace, home, separate));
  renameSync(grokHome, grokHome + '-previous');
  mkdirSync(grokHome, { mode: 0o700 });
  assert.throws(launch.check, refused('stale'));
  const next = await readGrokBuildControlLaunch(roots(workspace, home, separate));
  writeFileSync(join(grokHome, 'config.toml'), '[plugins]\ndisabled = []\n', { mode: 0o600 });
  assert.throws(next.check, refused('stale'));
  await assert.rejects(readGrokBuildControlLaunch(roots(workspace, home, separate)), ControlError);
});

test('isolated discovery pins an empty fallback before Grok can create it alongside a separate profile', async t => {
  const { roots, home, grokHome, input } = isolated(t);
  const profile = join(dirname(home), 'state');
  renameSync(grokHome, profile);
  const separate = roots(input.cwd, home, profile);
  const launch = await readGrokBuildControlLaunch(separate);
  assert.equal(statSync(grokHome).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(grokHome), []);
  launch.check();
  renameSync(grokHome, grokHome + '-old');
  mkdirSync(grokHome, { mode: 0o700 });
  assert.throws(launch.check, refused('stale'));
});

test('unregistered discovery and a rejected isolated root never create the fallback', async t => {
  const { input, grokHome } = fixture(t);
  const profile = grokHome + '-state';
  renameSync(grokHome, profile);
  const env = { HOME: input.probeEnv.HOME, GROK_HOME: profile };
  const separate = { ...input, native: { ...input.native, env }, probeEnv: env };
  (await readGrokBuildControlLaunch(separate)).check();
  assert.equal(existsSync(grokHome), false);
  chmodSync(input.cwd, 0o755);
  await assert.rejects(readGrokBuildControlLaunch({ ...separate, noAutoUpdate: true }), ControlError);
  assert.equal(existsSync(grokHome), false);
});

test('isolated launch rejects symlinks and rechecks all private directory modes', async t => {
  for (const key of ['HOME', 'GROK_HOME', 'cwd'] as const) {
    const { roots } = isolated(t);
    const input = roots();
    const path = key === 'cwd' ? input.cwd : input.probeEnv[key];
    const launch = await readGrokBuildControlLaunch(input);
    chmodSync(path, 0o755);
    assert.throws(launch.check, refused('stale'));
    await assert.rejects(readGrokBuildControlLaunch(input), ControlError);
    chmodSync(path, 0o700);
    renameSync(path, path + '-original');
    symlinkSync(path + '-original', path);
    assert.throws(launch.check, refused('stale'));
    await assert.rejects(readGrokBuildControlLaunch(input), ControlError);
  }
  const { roots, calls } = isolated(t);
  const input = roots();
  await assert.rejects(readGrokBuildControlLaunch({ ...input, check() {
    if (existsSync(join(input.probeEnv.HOME, 'calls'))) chmodSync(input.cwd, 0o755);
  } }), refused('stale'));
  assert.equal(calls(), '--no-auto-update --version\n');
});

function personalProfile(t: TestContext) {
  const sample = isolated(t);
  const personal = sample.home + '-personal';
  mkdirSync(personal, { mode: 0o700 });
  for (const name of ['HOME', 'GROK_HOME'] as const) {
    const saved = process.env[name];
    t.after(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
  }
  process.env.HOME = personal;
  delete process.env.GROK_HOME;
  return { ...sample, personal, standard: join(personal, '.grok') };
}

test('a global Grok profile cannot contain or lie within an isolated root', async t => {
  const { home, grokHome, input, roots, personal } = personalProfile(t);
  const alias = join(personal, 'alias');
  symlinkSync(grokHome, alias);
  for (const configured of [
    home, grokHome, input.cwd, dirname(home), alias, join(alias, 'missing'),
    join(home, 'other'), join(grokHome, 'nested'), join(input.cwd, 'nested'),
  ]) {
    process.env.GROK_HOME = configured;
    await assert.rejects(readGrokBuildControlLaunch(roots()), ControlError);
  }
  assert.equal(existsSync(join(home, 'calls')), false);
  process.env.GROK_HOME = join(personal, 'global');
  process.env.HOME = dirname(home);
  (await readGrokBuildControlLaunch(roots())).check();
});

test('the default personal profile protects its real target even with a separate configured global root', async t => {
  const { home, grokHome, roots, standard, personal } = personalProfile(t);
  process.env.GROK_HOME = join(personal, 'other');
  symlinkSync(grokHome, standard);
  await assert.rejects(readGrokBuildControlLaunch(roots()), ControlError);
  assert.equal(existsSync(join(home, 'calls')), false);
});

test('global profile drift after discovery blocks activation before the profile is created', async t => {
  const { grokHome, roots, personal, standard } = personalProfile(t);
  const input = { ...roots(), approvedSettings: { profile: { autoCompactThresholdPercent: 65 } } };
  const global = join(personal, 'global');
  mkdirSync(global, { mode: 0o700 });
  symlinkSync(global, standard);
  for (const change of [
    () => { process.env.GROK_HOME = global; },
    () => { renameSync(global, global + '-old'); mkdirSync(global, { mode: 0o700 }); },
    () => { unlinkSync(standard); symlinkSync(grokHome, standard); },
  ]) {
    const launch = await readGrokBuildControlLaunch(input);
    change();
    assert.throws(launch.check, refused('stale'));
    assert.throws(() => launch.activateThreshold(65), refused('stale'));
    assert.equal(existsSync(join(grokHome, 'config.toml')), false);
  }
});

test('update consent never authorizes a source or a settings write', async t => {
  const { roots, grokHome } = isolated(t);
  const input = roots();
  const profile = join(grokHome, 'config.toml');
  const launch = await readGrokBuildControlLaunch(input);
  assert.throws(() => launch.activateThreshold(65), refused('denied'));
  assert.equal(existsSync(profile), false);
  const settings = '[plugins]\ndisabled = []\n';
  writeFileSync(profile, settings, { mode: 0o600 });
  assert.throws(launch.check, refused('stale'));
  await assert.rejects(readGrokBuildControlLaunch(input), ControlError);
  const approved = await readGrokBuildControlLaunch({ ...input, approvedSettings: { profile: { disabledPlugins: [] } } });
  approved.check();
  assert.equal(readFileSync(profile, 'utf8'), settings);
  writeFileSync(join(grokHome, 'requirements.toml'), '[policy]\n');
  assert.throws(approved.check, refused('stale'));
});

test('separates executable, native build and public labels without gating releases or changing the ordinary reader', () => {
  assert.deepEqual(grokBuildControlVersion(version), {
    version: '2.0.31', build: '6601fc1d2a9d', publicVersion: '1.0.122', channel: 'unified',
    platform: `${process.platform}-${process.arch}`,
  });
  assert.equal(grokBuildControlVersion('grok 1.0.88 (2fe3608f7398) [stable]')?.version, '1.0.88');
  assert.equal(grokBuildControlVersion('grok 300.0.9 (2fe3608f7398) [beta]')?.version, '300.0.9');
  assert.equal(grokBuildVersionFromVersionOutput('grok 1.0.88'), '1.0.88');
  for (const invalid of ['grok 1.0.88', `${version}\n${version}`, 'grok 2.0.31 (invalid) [unified]']) {
    assert.equal(grokBuildControlVersion(invalid), undefined);
  }
});

test('binds CLI evidence across discovery and trial, with one root permission writer only on explicit selection', async t => {
  const { input, calls, expire } = fixture(t);
  const { native, cwd } = input;
  const launch = await readGrokBuildControlLaunch(input);
  expire();
  assert.equal(calls(), '--version\n--help\nagent --help\n');
  assert.deepEqual(launch.permissionModes, permissionModes);
  assert.deepEqual(launch.launchOptions, launchOptions);
  assert.ok(Object.isFrozen(launch.launchOptions));
  assert.deepEqual(createGrokBuildLaunch(native, undefined, cwd, launch).args, ['agent', '--no-leader', 'stdio']);
  for (const mode of launch.permissionModes) {
    const args = createGrokBuildLaunch(native, mode, cwd, launch).args;
    assert.deepEqual(args, ['--permission-mode', mode, 'agent', '--no-leader', 'stdio']);
    assert.ok(Object.isFrozen(args));
  }
  for (const mode of ['autoMode', 'yoloMode', '--no-auto-update']) {
    assert.throws(() => createGrokBuildLaunch(native, mode, cwd, launch), refused('unsupported'));
  }
  assert.deepEqual(createGrokBuildLaunch(native, undefined, cwd).args, ['agent', 'stdio']);
  assert.deepEqual(createGrokBuildLaunch(native, 'plan', cwd).args, ['--permission-mode', 'plan', 'agent', 'stdio']);
  assert.throws(() => createGrokBuildLaunch(native, undefined, cwd, undefined, { disablePlan: true }), refused('denied'));
  assert.throws(() => createGrokBuildLaunch(native, 'plan', cwd, launch, { disablePlan: true }), refused('invalid'));
  assert.throws(() => createGrokBuildLaunch({ ...native, clientInfo: { name: 'other', version: '1' } }, 'auto', cwd, launch), refused('stale'));
  assert.throws(() => createGrokBuildLaunch(native, undefined, input.probeEnv.HOME, launch), refused('stale'));
  assert.throws(() => createGrokBuildLaunch({ ...native, env: { ...native.env, PATH: '/bin' } }, undefined, cwd, launch), refused('stale'));
});

test('requires complete version, isolated probe environment, live discovery lease and independent agent syntax', async t => {
  const bad = fixture(t, { version: 'grok 1.2.3' });
  await assert.rejects(readGrokBuildControlLaunch(bad.input), refused('incomplete'));
  assert.equal(bad.calls(), '--version\n');
  const agent = fixture(t, { agent: '  --leader\n      Try --no-leader instead.' });
  await assert.rejects(readGrokBuildControlLaunch(agent.input), refused('unsupported'));
  const { input, expire } = fixture(t);
  await assert.rejects(readGrokBuildControlLaunch({ ...input, probeEnv: { ...input.probeEnv, XAI_API_KEY: '' } }), refused('denied'));
  expire();
  await assert.rejects(readGrokBuildControlLaunch(input), { name: 'AbortError' });
});

test('malformed, missing or unrelated help lists do not confer permission eligibility', async t => {
  for (const row of ['--other [possible values: default]', '--permission-mode <MODE>\n  -x, --other [possible values: auto]',
    '--permission-mode <MODE> [possible values: auto, auto]', `${launchHelp}\n${launchHelp}`]) {
    const { input } = fixture(t, { help: row });
    const launch = await readGrokBuildControlLaunch(input);
    assert.deepEqual(launch.permissionModes, []);
    assert.throws(() => createGrokBuildLaunch(input.native, 'auto', input.cwd, launch), refused('unsupported'));
  }
});

test('only eligible modes survive partial help, routing material stays out of executable probes', async t => {
  const { input, calls } = fixture(t, { help: '--permission-mode <MODE> [possible values: auto, plan]' });
  const native = { ...input.native, authMode: 'api_key' as const, env: { ...input.probeEnv, XAI_API_KEY: randomUUID() } };
  await assert.rejects(readGrokBuildControlLaunch({ ...input, native: { ...native, inheritedAuth: true } }), refused('denied'));
  const launch = await readGrokBuildControlLaunch({ ...input, native });
  assert.equal(calls(), '--version\n--help\nagent --help\n');
  assert.deepEqual(launch.permissionModes, ['auto', 'plan']);
  assert.deepEqual(launch.launchOptions, []);
  assert.throws(() => createGrokBuildLaunch(native, 'default', input.cwd, launch), refused('unsupported'));
  assert.throws(() => createGrokBuildLaunch(input.native, 'auto', input.cwd, launch), refused('stale'));
});

test('in-place executable replacement, settings and home changes invalidate launch evidence, incidental logs do not', async t => {
  const { input, grokHome, binaryPath } = fixture(t);
  const first = await readGrokBuildControlLaunch(input);
  writeFileSync(join(grokHome, 'agent.log'), '');
  first.check();
  appendFileSync(binaryPath, '\n');
  assert.throws(first.check, refused('stale'));
  const second = await readGrokBuildControlLaunch(input);
  writeFileSync(join(grokHome, 'config.toml'), '[ui]\npermission_mode = "plan"\n');
  assert.throws(second.check, refused('stale'));
  const inherited = await readGrokBuildControlLaunch(input);
  assert.deepEqual(inherited.permissionModes, []);
  assert.deepEqual(inherited.launchOptions, []);
  assert.throws(() => createGrokBuildLaunch(input.native, undefined, input.cwd, inherited, { disableMemory: true }), refused('unsupported'));
  assert.throws(() => createGrokBuildLaunch(input.native, 'default', input.cwd, inherited), refused('unsupported'));
  renameSync(grokHome, grokHome + '-old');
  mkdirSync(grokHome);
  assert.throws(inherited.check, refused('stale'));
});

test('only independently advertised launch options qualify, with exact inventory and rule spellings', async t => {
  for (const [rows, accepted] of [
    ['  --no-memory\n  --no-plan', ['disableMemory', 'disablePlan']],
    ['Options:\n  --no-plan\nExamples:\n  --no-memory', ['disablePlan']],
    ['  --no-memory <VALUE>', []],
    ['  --disallowed-tools <TOOLS>', ['disallowedTools']],
    ['  --deny <RULE>', ['denyRules']],
    ['  --disallowedTools <RULE>\n  --other <NAME> See --no-subagents\n  --no-plan-extra', []],
    ['  --no-memory\n  --no-memory\n  --disable-web-search', ['disableWebSearch']],
  ] as const) {
    const { input } = fixture(t, { help: rows });
    const launch = await readGrokBuildControlLaunch(input);
    assert.deepEqual(launch.launchOptions, accepted);
    assert.deepEqual(launch.permissionModes, []);
  }
});

test('an indented example or a conflicting short option cannot qualify a bare flag', async t => {
  for (const declaration of [
    '      --other <VALUE>\n          Example invocation:\n          --no-memory',
    '  -m, --no-memory <VALUE>\n      --no-memory',
    '      --no-memory\n  -m, --no-memory <VALUE>',
  ]) {
    const { input } = fixture(t, { help: 'Options:\n' + declaration + '\n      --no-plan' });
    const launch = await readGrokBuildControlLaunch(input);
    assert.deepEqual(launch.launchOptions, ['disablePlan'], declaration);
    assert.throws(() => createGrokBuildLaunch(input.native, undefined, input.cwd, launch, { disableMemory: true }), refused('unsupported'));
  }
});

test('installed tool and permission lists restrict both discovery and the final argument writer', async t => {
  const { input } = fixture(t, { help: [
    'Options:',
    '  --deny <RULE>',
    '      [possible values: Read]',
    '  --disallowed-tools <TOOLS>',
    '      [possible values: read_file, grep]',
    '  --other <VALUE>',
    '      [possible values: Bash, task]',
  ].join('\n') });
  const { native, cwd } = input;
  const launch = await readGrokBuildControlLaunch(input);
  assert.deepEqual(launch.launchOptions, ['disallowedTools', 'denyRules']);
  assert.deepEqual(launch.toolIds, ['read_file', 'grep']);
  assert.deepEqual(launch.denyRules, ['Read']);
  assert.ok(Object.isFrozen(launch.toolIds));
  assert.ok(Object.isFrozen(launch.denyRules));
  const args = createGrokBuildLaunch(native, undefined, cwd, launch, { disallowedTools: ['grep'], denyRules: ['Read'] }).args;
  assert.deepEqual(args, ['--disallowed-tools', 'grep', '--deny', 'Read', 'agent', '--no-leader', 'stdio']);
  for (const changed of [
    { disallowedTools: ['grep', 'task'] }, { denyRules: ['Read', 'Bash'] }, { denyRules: ['Task'] },
    { disallowedTools: ['web_search'] }, { disallowedTools: ['web_fetch'] }, { disallowedTools: ['list_dir'] },
  ] as const) {
    assert.throws(() => createGrokBuildLaunch(native, undefined, cwd, launch, changed), refused('unsupported'));
  }
});

test('new names in installed help do not widen either supported namespace', async t => {
  const { input } = fixture(t, { help: [
    '  --deny <RULE>',
    '      [possible values: NewRule, Edit]',
    '  --disallowed-tools <TOOLS>',
    '      [possible values: grep, new_tool]',
  ].join('\n') });
  const launch = await readGrokBuildControlLaunch(input);
  assert.deepEqual(launch.toolIds, ['grep']);
  assert.deepEqual(launch.denyRules, ['Edit']);
});

test('an unusable enumeration withholds only its own launch option', async t => {
  for (const [declaration, remaining] of [
    ['--deny <RULE>\n      [possible values: Read]\n      [possible values: Edit]', 'disallowedTools'],
    ['--deny <RULE>\n      [possible values: Read, ]', 'disallowedTools'],
    ['--deny <RULE>\n      [possible values: NewRule]', 'disallowedTools'],
    ['--disallowed-tools <TOOLS>\n      [possible values: grep]\n      [possible values: task]', 'denyRules'],
    ['--disallowed-tools <TOOLS>\n      [possible values: read_file, grep', 'denyRules'],
    ['--disallowed-tools <TOOLS>\n      [possible values: grep, grep]', 'denyRules'],
  ] as const) {
    const other = remaining === 'denyRules' ? '--deny <RULE>' : '--disallowed-tools <TOOLS>';
    const { input } = fixture(t, { help: 'Options:\n  ' + declaration + '\n  ' + other });
    const launch = await readGrokBuildControlLaunch(input);
    assert.deepEqual(launch.launchOptions, [remaining], declaration);
    const withheld = remaining === 'denyRules' ? { disallowedTools: ['grep'] } as const : { denyRules: ['Read'] } as const;
    assert.throws(() => createGrokBuildLaunch(input.native, undefined, input.cwd, launch, withheld), refused('unsupported'));
  }
});

test('long flag examples retain their owning list and short-only options begin an independent list', async t => {
  const { input } = fixture(t, { help: [
    'Options:',
    '      --deny <RULE>',
    '          For example:',
    '          -d Read',
    '          --disallowedTools Read',
    '          [possible values: Read]',
    '      --permission-mode <MODE>',
    '  -x <VALUE>',
    '          [possible values: auto]',
  ].join('\n') });
  const launch = await readGrokBuildControlLaunch(input);
  assert.deepEqual(launch.denyRules, ['Read']);
  assert.deepEqual(launch.permissionModes, []);
  assert.throws(() => createGrokBuildLaunch(input.native, undefined, input.cwd, launch, { denyRules: ['Bash'] }), refused('unsupported'));
  assert.throws(() => createGrokBuildLaunch(input.native, 'auto', input.cwd, launch), refused('unsupported'));
});

test('a short alias aligned at its own start still conflicts with a bare declaration', async t => {
  const { input } = fixture(t, { help: 'Options:\n  -m, --no-memory <VALUE>\n  --no-memory\n  --no-plan' });
  assert.deepEqual((await readGrokBuildControlLaunch(input)).launchOptions, ['disablePlan']);
});

test('an indented short example cannot drop a restriction or introduce a new mode', async t => {
  const { input } = fixture(t, { help: [
    '  --deny <RULE>', '      -d Read', '      [possible values: Read]',
    '  --permission-mode <MODE>', '      -x <VALUE>', '      [possible values: auto]',
  ].join('\n') });
  const launch = await readGrokBuildControlLaunch(input);
  assert.deepEqual(launch.denyRules, ['Read']);
  assert.deepEqual(launch.permissionModes, []);
});
