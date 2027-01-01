// ------------------------------------------------------------------------------------------------
//                controlledSettings.ts - Owned profile and project source fixtures for controlled launch
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import {
  appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ControlError } from '@agen-ai/provider-kit';
import { parse as parseToml } from 'smol-toml';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '../../src/node/controls/index.js';
import { readGrokBuildControlLaunch } from '../../src/node/controls/launch.js';
import { launchOptions, permissionModes, type LaunchTrial } from './controlledLaunchOptions.js';

type Fixture = {
  readonly input: Parameters<typeof readGrokBuildControlLaunch>[0];
  readonly grokHome: string;
  readonly binaryPath: string;
};
type Grant = NonNullable<GrokBuildControlledProviderOptions['approvedSettings']>;

const plugins = '[plugins]\ndisabled = []\n';
const threshold = (value: number) => `[session]\nauto_compact_threshold_percent = ${value}\n`;
const disabledPlugins = [] as const;
const allowed = { profile: { disabledPlugins } };
const stale = (error: unknown) => error instanceof ControlError && error.reason.code === 'stale';

function write(path: string, contents: string | Buffer) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, contents, { mode: 0o600, flag: 'wx' });
}

/** Observe the actual profile at the scripted process boundary, including the threshold-only creation path. */
export function setupTrialProfile(homePath: string, cwd: string, trial: LaunchTrial) {
  const profile = join(homePath, 'config.toml');
  const percent = trial.approvedSettings?.profile?.autoCompactThresholdPercent;
  const original = trial.profileText ?? (trial.prewritten ? `# host profile\n${plugins}\n${threshold(percent!)}` : undefined);
  if (original !== undefined) write(profile, original);
  if (trial.approvedSettings?.project) write(join(cwd, '.grok', 'config.toml'), plugins);
  function checkProfile(home: string | undefined, probe: boolean) {
    assert.equal(home, homePath);
    if (original === undefined && (probe || percent === undefined)) {
      assert.equal(existsSync(profile), false);
      return percent === undefined ? undefined : 85;
    }
    const contents = readFileSync(profile, 'utf8');
    if (original !== undefined) assert.equal(contents, original);
    assert.equal(statSync(profile).mode & 0o777, 0o600);
    if (percent !== undefined && trial.profileText === undefined) assert.deepEqual(parseToml(contents), {
      ...(trial.prewritten && { plugins: { disabled: [] } }), session: { auto_compact_threshold_percent: percent },
    });
    return percent;
  }
  return { profile, checkProfile, missing: original === undefined };
}

export function usePersonalHome(t: TestContext, home: string) {
  const personal = home + '-personal';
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
  return { personal, standard: join(personal, '.grok') };
}

export function testApprovedGrokSettings(fixture: (t: TestContext) => Fixture) {
  function setup(t: TestContext) {
    const { input, grokHome, binaryPath } = fixture(t);
    return {
      grokHome, binaryPath, input, profile: join(grokHome, 'config.toml'),
      project: join(input.cwd, '.grok', 'config.toml'),
      read: (approvedSettings?: Grant) => readGrokBuildControlLaunch({ ...input, ...(approvedSettings && { approvedSettings }) }),
    };
  }

  test('the constructor only admits a closed application grant and never reads settings accessors', t => {
    const { input, grokHome, binaryPath } = setup(t);
    const options = {
      version: 1, env: { HOME: input.probeEnv.HOME! }, homePath: grokHome, binaryPath, credentials: 'harness-login',
      clientInfo: { name: 'test', version: '1' }, readAuthority: () => 'owned', readApproval: () => null,
    } as const;
    const domains = ['search.example'];
    const badDomains = [
      null, 'search.example', [], [false], [...domains, ...domains], ['a.io', 'b.io', 'c.io', 'd.io', 'e.io', 'f.io'],
      ...['', 'localhost', '127.0.0.1', '::1', 'A.example', 'münich.example', '*.example', 'search.example.',
        'https://search.example', 'search.example:123', '.example', 'a..example', 'a_b.example', '-a.example',
        'a-.example', 'a.example/path', 'a.example ', 'a'.repeat(64) + '.example'].map(domain => [domain]),
    ];
    const badWebSettings = [
      null, {}, [], { webFetch: 1 }, { web_fetch: true }, { webFetch: false, fetchAllowedDomains: domains },
      { disable_web_search: true }, ...[null, 0, 1, 'true', 'false'].map(disableWebSearch => ({ disableWebSearch })),
      { disableWebSearch: true, searchAllowedDomains: domains }, { disableWebSearch: true, searchExcludedDomains: domains },
      { searchAllowedDomains: domains, searchExcludedDomains: ['other.example'] },
      { get webFetch() { return assert.fail('web setting accessor invoked'); } },
      ...['searchAllowedDomains', 'searchExcludedDomains', 'fetchAllowedDomains'].flatMap(name =>
        badDomains.map(value => ({ [name]: value }))),
    ];
    for (const value of [null, {}, [], { project: {} }, { profile: {} }, { project: { autoCompactThresholdPercent: 65 } },
      { project: { disabledPlugins, webSettings: { webFetch: true } } },
      { project: { disabledPlugins, webSettings: { disableWebSearch: true } } },
      ...badWebSettings.map(webSettings => ({ profile: { webSettings } })),
      { profile: { disabledPlugins: ['foo'] } }, { project: { disabledPlugins: false } },
      { profile: { disabledPlugins, permissionMode: 'auto' } }, { ...allowed, path: '/config.toml' },
      ...[-1, -0, 1.5, 101, true, '65', null, undefined].map(autoCompactThresholdPercent => ({ profile: { autoCompactThresholdPercent } })),
    ]) {
      assert.throws(() => createGrokBuildControlledProvider({ ...options, approvedSettings: value as Grant }), TypeError);
    }
    const accessor = { get approvedSettings(): Grant { return assert.fail('settings accessor invoked'); } };
    assert.throws(() => createGrokBuildControlledProvider(Object.assign(accessor, options)), TypeError);
    assert.throws(() => createGrokBuildControlledProvider({
      ...options, approvedSettings: { get profile(): Grant['profile'] { return assert.fail('profile accessor invoked'); } },
    }), TypeError);
  });

  test('a project disable_web_search cannot supply or override the approved profile value', async t => {
    for (const prewritten of [true, false]) {
      const { read, input, profile, project } = setup(t);
      if (prewritten) write(profile, 'disable_web_search = false\n');
      write(project, 'disable_web_search = true\n');
      await assert.rejects(read({ profile: { webSettings: { disableWebSearch: !prewritten } } }), ControlError);
      assert.equal(existsSync(join(input.probeEnv.HOME!, 'calls')), false);
      assert.equal(existsSync(profile), prewritten);
    }
  });

  test('web profile approval alone requires private roots before any Grok probe and throughout the Trial', async t => {
    const grant = { profile: { webSettings: { webFetch: false } } };
    for (const key of ['HOME', 'GROK_HOME', 'cwd'] as const) {
      const { read, input, profile } = setup(t);
      write(profile, '[features]\nweb_fetch = false\n');
      const dir = key === 'cwd' ? input.cwd : input.probeEnv[key]!;
      chmodSync(dir, 0o755);
      await assert.rejects(read(grant), ControlError);
      assert.equal(existsSync(join(input.probeEnv.HOME!, 'calls')), false);
      chmodSync(dir, 0o700);
      const launch = await read(grant);
      assert.equal(launch.noAutoUpdate, undefined);
      chmodSync(dir, 0o755);
      assert.throws(launch.check, stale);
    }
  });

  test('an explicitly approved plugin baseline can come from either owned layer or both', async t => {
    for (const approved of [allowed, { project: { disabledPlugins } }, { ...allowed, project: { disabledPlugins } }]) {
      const { read, profile, project } = setup(t);
      if ('profile' in approved) write(profile, plugins);
      if ('project' in approved) write(project, plugins);
      const unapproved = await read();
      assert.deepEqual(unapproved.permissionModes, []);
      assert.deepEqual(unapproved.launchOptions, []);
      const launch = await read(approved);
      assert.deepEqual(launch.permissionModes, permissionModes);
      assert.deepEqual(launch.launchOptions, launchOptions);
      assert.equal(launch.autoCompactThresholdPercent, undefined);
      assert.throws(() => launch.activateThreshold(0), ControlError);
      launch.check();
    }
  });

  test('a precomposed profile with plugins and an exact integer is read-only even on matching selection', async t => {
    const { read, profile, project } = setup(t);
    const contents = `# host-owned\n${threshold(65)}\n${plugins}`;
    write(profile, contents);
    write(project, plugins);
    const original = statSync(profile, { bigint: true });
    const launch = await read({ profile: { disabledPlugins, autoCompactThresholdPercent: 65 }, project: { disabledPlugins } });
    assert.equal(launch.autoCompactThresholdPercent, 65);
    launch.check();
    launch.activateThreshold(65);
    assert.equal(readFileSync(profile, 'utf8'), contents);
    assert.equal(statSync(profile, { bigint: true }).ctimeNs, original.ctimeNs);
    appendFileSync(project, '# still parses identically\n');
    assert.throws(launch.check, stale);
  });

  for (const location of ['configured', 'symlinked default']) {
    function pointAtTrial(standard: string, grokHome: string) {
      if (location === 'configured') process.env.GROK_HOME = grokHome;
      else symlinkSync(grokHome, standard);
    }

    test(`threshold-only discovery rejects the ${location} personal profile before probing`, async t => {
      const { input, grokHome, read, profile } = setup(t);
      const home = input.probeEnv.HOME!;
      const { standard } = usePersonalHome(t, home);
      pointAtTrial(standard, grokHome);
      await assert.rejects(read({ profile: { autoCompactThresholdPercent: 0 } }), ControlError);
      assert.equal(existsSync(join(home, 'calls')), false);
      assert.equal(existsSync(profile), false);
    });

    test(`threshold-only activation refuses drift of the ${location} personal profile before writing`, async t => {
      const { input, grokHome, read, profile } = setup(t);
      const { standard } = usePersonalHome(t, input.probeEnv.HOME!);
      const launch = await read({ profile: { autoCompactThresholdPercent: 65 } });
      pointAtTrial(standard, grokHome);
      assert.throws(() => launch.activateThreshold(65), stale);
      assert.equal(existsSync(profile), false);
    });
  }

  test('only a selected authorized threshold creates one private profile, including zero', async t => {
    for (const value of [0, 1, 65, 100]) {
      const { read, profile, project } = setup(t);
      write(project, plugins);
      const launch = await read({ profile: { autoCompactThresholdPercent: value }, project: { disabledPlugins } });
      assert.equal(launch.autoCompactThresholdPercent, value);
      launch.check();
      assert.throws(() => launch.activateThreshold(value === 0 ? 1 : 0), ControlError);
      assert.equal(existsSync(profile), false);
      launch.activateThreshold(value);
      assert.equal(readFileSync(profile, 'utf8'), threshold(value));
      assert.equal(statSync(profile).mode & 0o777, 0o600);
      assert.equal(readFileSync(project, 'utf8'), plugins);
      launch.check();
      renameSync(profile, profile + '.old');
      write(profile, threshold(value));
      assert.throws(launch.check, stale);
    }
  });

  test('later caller mutations cannot redirect the approved percentage or add settings to the file', async t => {
    const { read, profile } = setup(t);
    const grant = { profile: { autoCompactThresholdPercent: 65 } };
    const launch = await read(grant);
    grant.profile.autoCompactThresholdPercent = 100;
    assert.throws(() => launch.activateThreshold(100), ControlError);
    assert.equal(existsSync(profile), false);
    launch.activateThreshold(65);
    assert.equal(readFileSync(profile, 'utf8'), threshold(65));
  });

  test('unknown, duplicated, malformed, oversized or mismatched claims are refused before probing', async t => {
    const { read, profile, input } = setup(t);
    const grant = { profile: { disabledPlugins, autoCompactThresholdPercent: 65 } };
    const matching = threshold(65) + plugins;
    await assert.rejects(read(grant), ControlError);
    for (const data of [
      '', plugins, threshold(65), threshold(64) + plugins, threshold(65).replace('65', '65.0') + plugins,
      matching + plugins, matching + 'disabled = []\n', matching + '[ui]\npermission_mode = "plan"\n',
      matching + '[cli]\nauto_update = false\n', matching + '[extra]\n', matching + 'invalid',
      matching + 'autoMode = true\n', matching + 'yoloMode = false\n', matching + '#'.repeat(65_536),
      Buffer.concat([Buffer.from(matching + '#'), Buffer.from([0xff])]),
    ]) {
      write(profile, data);
      await assert.rejects(read(grant), ControlError);
      unlinkSync(profile);
    }
    assert.equal(existsSync(join(input.probeEnv.HOME!, 'calls')), false);
  });

  test('a project can never supply the session percentage, nor can a competing layer supply a writer', async t => {
    const { read, profile, project, input, grokHome } = setup(t);
    write(project, threshold(65) + plugins);
    await assert.rejects(read({ project: { disabledPlugins } }), ControlError);
    unlinkSync(project);
    write(profile, plugins);
    for (const path of [project, join(dirname(input.cwd), '.grok', 'config.toml'), join(grokHome, 'requirements.toml'),
      join(grokHome, 'managed_config.toml'), join(grokHome, 'staged', 'managed_config_refresh.json')]) {
      write(path, threshold(65));
      await assert.rejects(read(allowed), ControlError);
      unlinkSync(path);
    }
  });

  test('private owned files and directories reject links, changed ownership modes and replacement', async t => {
    const { read, profile, grokHome, project } = setup(t);
    write(profile, plugins);
    chmodSync(profile, 0o644);
    await assert.rejects(read(allowed), ControlError);
    chmodSync(profile, 0o600);
    chmodSync(grokHome, 0o755);
    await assert.rejects(read(allowed), ControlError);
    chmodSync(grokHome, 0o700);
    linkSync(profile, profile + '.link');
    await assert.rejects(read(allowed), ControlError);
    unlinkSync(profile + '.link');
    renameSync(profile, profile + '.source');
    symlinkSync(profile + '.source', profile);
    await assert.rejects(read(allowed), ControlError);
    unlinkSync(profile);
    write(project, plugins);
    const launch = await read({ project: { disabledPlugins } });
    renameSync(dirname(project), dirname(project) + '.old');
    symlinkSync(dirname(project) + '.old', dirname(project));
    assert.throws(launch.check, stale);
    await assert.rejects(read({ project: { disabledPlugins } }), ControlError);
  });

  test('arrival or replacement after discovery prevents projection and leaves host files untouched', async t => {
    const grant = { profile: { autoCompactThresholdPercent: 65 } };
    const { read, profile, grokHome } = setup(t);
    const missing = await read(grant);
    write(profile, threshold(65));
    assert.throws(() => missing.activateThreshold(65), stale);
    assert.equal(readFileSync(profile, 'utf8'), threshold(65));
    unlinkSync(profile);
    const replaced = await read(grant);
    renameSync(grokHome, grokHome + '.old');
    mkdirSync(grokHome, { mode: 0o700 });
    assert.throws(() => replaced.activateThreshold(65), stale);
    assert.equal(existsSync(profile), false);
  });

  test('an approved profile cannot target the checkout or its project configuration', async t => {
    const { input } = setup(t);
    chmodSync(input.cwd, 0o700);
    mkdirSync(join(input.cwd, '.grok'), { mode: 0o700 });
    for (const GROK_HOME of [input.cwd, join(input.cwd, '.grok')]) {
      const probeEnv = { ...input.probeEnv, GROK_HOME };
      await assert.rejects(readGrokBuildControlLaunch({
        ...input, probeEnv, native: { ...input.native, env: probeEnv }, approvedSettings: { profile: { autoCompactThresholdPercent: 65 } },
      }), ControlError);
      assert.equal(existsSync(join(GROK_HOME, 'config.toml')), false);
    }
  });
}
