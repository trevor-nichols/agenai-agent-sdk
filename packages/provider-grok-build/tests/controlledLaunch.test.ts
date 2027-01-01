// ------------------------------------------------------------------------------------------------
//                controlledLaunch.test.ts - Installed Grok launch choices and source fences
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ControlError } from '@agen-ai/provider-kit';
import { readGrokBuildControlLaunch } from '../src/node/controls/launch.js';
import { createGrokBuildLaunch } from '../src/node/launch.js';
import type { GrokBuildNativeRuntimeOptions } from '../src/node/nativeContracts.js';
import { grokBuildControlVersion, grokBuildVersionFromVersionOutput } from '../src/node/version.js';

const version = 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]';
const help = '  --permission-mode <MODE>\n      Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]';

function fixture(t: TestContext, output: { version?: string; help?: string; agent?: string } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-launch-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const grokHome = join(home, '.grok');
  const cwd = join(root, 'work');
  mkdirSync(grokHome, { recursive: true });
  mkdirSync(cwd);
  const binaryPath = join(root, 'grok');
  writeFileSync(binaryPath, `#!/bin/sh
[ -z "$XAI_API_KEY" ] || exit 8
echo "$*" >> "$HOME/calls"
case "$*" in
  --version) echo '${output.version ?? version}' ;;
  --help) echo '${output.help ?? help}' ;;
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
  assert.deepEqual(launch.permissionModes, ['default', 'auto', 'bypassPermissions']);
  assert.deepEqual(createGrokBuildLaunch(native, undefined, cwd, launch).args, ['agent', '--no-leader', 'stdio']);
  for (const mode of launch.permissionModes) {
    const args = createGrokBuildLaunch(native, mode, cwd, launch).args;
    assert.deepEqual(args, ['--permission-mode', mode, 'agent', '--no-leader', 'stdio']);
    assert.ok(Object.isFrozen(args));
  }
  for (const mode of ['acceptEdits', 'dontAsk', 'plan', 'autoMode', 'yoloMode', '--no-auto-update']) {
    assert.throws(() => createGrokBuildLaunch(native, mode, cwd, launch), refused('unsupported'));
  }
  assert.deepEqual(createGrokBuildLaunch(native, undefined, cwd).args, ['agent', 'stdio']);
  assert.deepEqual(createGrokBuildLaunch(native, 'plan', cwd).args, ['--permission-mode', 'plan', 'agent', 'stdio']);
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
    '--permission-mode <MODE> [possible values: auto, auto]', `${help}\n${help}`]) {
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
  assert.deepEqual(launch.permissionModes, ['auto']);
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
  assert.throws(() => createGrokBuildLaunch(input.native, 'default', input.cwd, inherited), refused('unsupported'));
  renameSync(grokHome, grokHome + '-old');
  mkdirSync(grokHome);
  assert.throws(inherited.check, refused('stale'));
});
