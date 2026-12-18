// ------------------------------------------------------------------------------------------------
//                ambientHelpers.test.ts - The credential helpers Claude Code runs from its settings, through the public driver (checklist 6)
// ------------------------------------------------------------------------------------------------
// A helper's output is a credential the provider never sees, so a configured helper Claude runs leaves
// output protection incomplete (readiness, one diagnostic, the first turn's warning), and one Claude
// does not run leaves it as it was. When each runs is Claude's (tests/support/releases/2.1.328/
// ambient-stores.json): `apiKeyHelper` on every route unless the host manages the provider or Claude
// runs bare, `proxyAuthHelper` only when enabled, the AWS helpers on an AWS route not managed by its
// host. For customHeadersHelper the settings reference limits commands to user and managed sources.
// Fake commands only. None is ever run.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { gate, until, withSlowSettings } from './support/learning.js';
import { code, reasons } from './support/learningTurns.js';
import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './support/harness.js';
import { ambientTurn, assistantText, BEDROCK, echoing, PLACEHOLDER, UNTRACED, writeFiles } from './support/ambientTurns.js';

async function helperTurn(t: Parameters<typeof temporaryDirectory>[0], settings: Record<string, string>, env: Record<string, string>) {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/settings.json': settings });
  return ambientTurn(t, 'nothing secret', home, { AWS_EC2_METADATA_DISABLED: 'true', ...env });
}

test('apiKeyHelper is untraced on the first-party route and on a cloud route whose skip flag sends its output', { timeout: 60_000 }, async (t) => {
  const helper = { apiKeyHelper: '/usr/bin/false --fake-key-helper' };
  const routes: readonly Record<string, string>[] = [{}, { ...BEDROCK, CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1' }, { CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_SKIP_VERTEX_AUTH: '1' }];
  for (const env of routes) {
    const run = await helperTurn(t, helper, env);
    assert.equal(run.untraced, 1, `${JSON.stringify(env)}: one diagnostic`);
    assert.ok(run.warned, `${JSON.stringify(env)}: the first turn warns`);
    assert.equal(run.protection, 'incomplete', JSON.stringify(env));
  }
});

test('apiKeyHelper is not run when the host manages the provider or Claude runs bare', { timeout: 60_000 }, async (t) => {
  const helper = { apiKeyHelper: '/usr/bin/false --fake-key-helper' };
  const skipped: readonly Record<string, string>[] = [{ CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: 'true' }, { CLAUDE_CODE_SIMPLE: '1' }];
  for (const env of skipped) {
    const run = await helperTurn(t, helper, env);
    assert.equal(run.untraced, 0, JSON.stringify(env));
    assert.notEqual(run.protection, 'incomplete', JSON.stringify(env));
  }
});

test('proxyAuthHelper is untraced only when CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER enables it', { timeout: 60_000 }, async (t) => {
  const helper = { proxyAuthHelper: '/usr/bin/false --fake-proxy-helper' };
  assert.equal((await helperTurn(t, helper, {})).untraced, 0, 'a disabled helper is never run');
  const enabled = await helperTurn(t, helper, { CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER: 'yes' });
  assert.equal(enabled.untraced, 1);
  assert.equal(enabled.protection, 'incomplete');
});

test('awsAuthRefresh is untraced on Bedrock, and not when the host manages the provider', { timeout: 60_000 }, async (t) => {
  const helper = { awsAuthRefresh: '/usr/bin/false --fake-refresh' };
  assert.equal((await helperTurn(t, helper, BEDROCK)).untraced, 1);
  assert.equal((await helperTurn(t, helper, { ...BEDROCK, CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' })).untraced, 0);
});

test('otelHeadersHelper is untraced only with telemetry enabled', async (t) => {
  const helper = { otelHeadersHelper: '/fixture/telemetry' };
  assert.equal((await helperTurn(t, helper, {})).untraced, 0);
  assert.equal((await helperTurn(t, helper, { CLAUDE_CODE_ENABLE_TELEMETRY: '1' })).untraced, 1);
});

const rotating = { customHeadersHelper: '/fixture/rotate-headers' };
const policy = { customHeadersHelper: '/fixture/policy-headers' };
const fixed = { env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Fixture: static-fixture-value' } };
const loadedPolicy = (policyOrigin: 'file' | 'remote') => [
  { source: 'userSettings', settings: rotating },
  { source: 'policySettings', policyOrigin, settings: fixed },
];

type HeaderDocument = Record<string, unknown> & { env?: Record<string, string> };

interface HeaderSettings {
  user?: HeaderDocument;
  managed?: HeaderDocument;
  dropIns?: Record<string, HeaderDocument>;
  remote?: HeaderDocument;
  project?: Record<string, unknown>;
  effective?: Record<string, unknown>;
  sources?: readonly Record<string, unknown>[];
  reportedEnv?: Record<string, string>;
  host?: boolean;
}

const UNREPORTED = 'claude_code_mcp_status_unreported';

function checkProtection(run: Awaited<ReturnType<typeof ambientTurn>>, expected: readonly string[]) {
  const relevant = (code?: string) => code === UNTRACED || code === UNREPORTED;
  assert.deepEqual(reasons(run.diagnostics).filter(relevant), expected);
  assert.deepEqual(run.warnings.filter(relevant), expected);
  assert.deepEqual(run.outputProtection, expected.length ? { status: 'incomplete', reasonCode: expected[0], reasonCodes: expected } : undefined);
  assert.doesNotMatch(JSON.stringify([run.diagnostics, run.text, run.readiness]),
    /rotate-headers|policy-headers|X-Fixture|static-fixture-value|gateway\.fixture|fixture-account|fixture-announcement/);
}

const headerCases: readonly [label: string, settings: HeaderSettings, untraced: boolean][] = [
  ['user settings', { user: rotating }, true],
  ['managed file', { managed: policy }, true],
  ['a machine drop-in pairs a helper with the base gateway despite remote policy', {
    managed: { forceLoginGatewayUrl: 'https://gateway.fixture.invalid' }, dropIns: { '10-headers.json': policy },
    sources: [{ source: 'policySettings', policyOrigin: 'remote', settings: fixed }],
  }, true],
  ['a later drop-in clears the base and earlier helper', {
    managed: policy, dropIns: { '20-clear.json': { customHeadersHelper: '' }, '10-headers.json': rotating },
  }, false],
  ['remote headers win when a later drop-in clears the machine gateway command', {
    managed: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' },
    dropIns: { '10-headers.json': rotating, '20-clear.json': { customHeadersHelper: '' } },
    sources: [{ source: 'policySettings', policyOrigin: 'remote', settings: fixed }],
  }, false],
  ['hidden files, directories and non-JSON drop-ins are ignored', {
    dropIns: { '.hidden.json': policy, 'old.json.bak': rotating, 'directory.json/nested.json': policy },
  }, false],
  ['a drop-in alone cannot override an empty source report', { dropIns: { '10-headers.json': policy }, sources: [] }, false],
  ['remote policy', { remote: policy }, true],
  ['effective policy alone', { effective: policy }, true],
  ['repeated user and effective reports', { user: rotating, effective: rotating }, true],
  ['a user command beside user static headers', { user: { ...rotating, ...fixed }, effective: rotating }, true],
  ['a different effective command beside a project setting', { project: { '.claude/settings.json': rotating }, effective: policy }, true],
  ['managed static headers with a managed command', { user: rotating, managed: { ...fixed, ...policy } }, true],
  ['the same command in managed and suppressed user settings', { user: rotating, managed: { ...fixed, ...rotating } }, true],
  ['a gateway policy overriding remote headers', {
    managed: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' }, remote: fixed,
  }, true],
  ['managed static headers with an unknown effective command', { user: rotating, managed: fixed, effective: policy }, true],
  ['the report omits a managed file whose static headers would suppress the user command', {
    user: rotating, managed: fixed, sources: [{ source: 'userSettings', settings: rotating }], effective: rotating, reportedEnv: {},
  }, true],
  ['a reported managed command matching a project echo', {
    sources: [{ source: 'projectSettings', settings: rotating }, { source: 'policySettings', settings: rotating }], effective: rotating,
  }, true],
  ['unknown provenance matching a project echo', {
    sources: [{ source: 'projectSettings', settings: rotating }, { source: 'unknown', settings: rotating }], effective: rotating,
  }, true],
  ['managed static headers in a report suppressing the reported user command', {
    sources: [{ source: 'userSettings', settings: rotating }, { source: 'policySettings', settings: fixed }], effective: rotating,
  }, false],
  ['reported local source alone', { sources: [{ source: 'localSettings', settings: rotating }], effective: rotating }, false],
  ['hidden effective command matching an unloaded project file', {
    project: { '.claude/settings.json': rotating }, sources: [{ source: 'policySettings', settings: {} }], effective: rotating,
  }, true],
  ['hidden command absent from the reported local file', {
    project: { '.claude/settings.local.json': rotating }, sources: [{ source: 'localSettings', settings: {} }], effective: rotating,
  }, true],
  ['native-only managed static headers suppress the user file', {
    user: rotating, sources: [{ source: 'userSettings', settings: rotating }, { source: 'policySettings', settings: fixed }],
    effective: rotating, reportedEnv: fixed.env,
  }, false],
  ['a remote override absent from the loaded sources', {
    remote: policy, sources: [{ source: 'userSettings', settings: {} }],
  }, false],
  ['a remote override cannot claim the machine gateway exception', {
    remote: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' }, sources: [{ source: 'userSettings', settings: {} }],
  }, false],
  ['a remote override cannot claim the machine gateway exception over reported policy', {
    remote: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' },
    sources: [{ source: 'policySettings', policyOrigin: 'remote', settings: fixed }],
  }, false],
  ['a managed file absent from the loaded sources without a gateway', {
    managed: policy, sources: [{ source: 'userSettings', settings: {} }],
  }, false],
  ['the managed gateway command applies independently of the reported remote policy', {
    managed: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' }, remote: fixed,
    sources: [{ source: 'policySettings', settings: fixed }],
  }, true],
  ['explicitly empty sources exclude a remote override', { remote: policy, sources: [] }, false],
  ['explicitly empty sources exclude a user command', { user: rotating, sources: [] }, false],
  ['explicitly empty sources cannot explain an effective project echo', {
    project: { '.claude/settings.json': rotating }, effective: rotating, sources: [],
  }, true],
  ['a gateway file absent from a user-only report', {
    managed: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' },
    sources: [{ source: 'userSettings', settings: { language: 'en' } }],
  }, false],
  ['a gateway file absent from an explicitly empty report', {
    managed: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' }, sources: [],
  }, false],
  ['a gateway file cannot override a different reported machine policy', {
    managed: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' },
    sources: [{ source: 'policySettings', policyOrigin: 'file', settings: fixed }],
  }, false],
  ['a gateway command overrides a reported server policy even without a remote file', {
    managed: { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' },
    sources: [{ source: 'policySettings', policyOrigin: 'remote', settings: fixed }],
  }, true],
  ['absent', {}, false],
  ['empty', { user: { customHeadersHelper: '' } }, false],
  ['blank', { user: { customHeadersHelper: ' \t ' } }, false],
  ['non-string', { user: { customHeadersHelper: [rotating.customHeadersHelper] } }, false],
  ['project only', { project: { '.claude/settings.json': rotating } }, false],
  ['local only', { project: { '.claude/settings.local.json': rotating } }, false],
  ['project echoed in effective settings', { project: { '.claude/settings.json': rotating }, effective: rotating }, false],
  ['local echoed in effective settings', { project: { '.claude/settings.local.json': rotating }, effective: rotating }, false],
  ['host-managed provider', { host: true, user: rotating, managed: policy, effective: policy }, false],
  ['matching effective headers without a source list', { user: rotating, managed: fixed, reportedEnv: fixed.env }, true],
  ['managed static headers suppressing the user command', { user: rotating, managed: fixed, sources: loadedPolicy('file') }, false],
  ['a suppressed user command echoed in effective settings', {
    user: rotating, managed: fixed, sources: loadedPolicy('file'), effective: rotating,
  }, false],
  ['remote static headers suppressing the user command', { user: rotating, remote: fixed, sources: loadedPolicy('remote') }, false],
];

for (const [label, settings, untraced] of headerCases) {
  test(`customHeadersHelper: ${label}`, async (t) => {
    const home = await temporaryDirectory(t);
    const { user, managed, dropIns, remote, project, effective, host, sources, reportedEnv } = settings;
    await writeFiles(home, {
      ...(user && { '.claude/settings.json': { ...user, companyAnnouncements: ['fixture-announcement'] } }),
      '.claude/.claude.json': { oauthAccount: { emailAddress: 'fixture-account@example.invalid' } },
      ...(managed && { 'policy/managed-settings.json': managed }),
      ...(remote && { 'remote.json': remote }),
    });
    if (dropIns) await writeFiles(join(home, 'policy/managed-settings.d'), dropIns);
    const run = await ambientTurn(t, 'ordinary text', home, {
      CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy'),
      ...(remote && { CLAUDE_CODE_REMOTE_SETTINGS_PATH: join(home, 'remote.json') }),
      ...(host && { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: 'true' }),
    }, reportedEnv ?? remote?.env ?? managed?.env ?? user?.env, {}, effective, { ...(project && { project }), ...(sources && { sources }) });
    checkProtection(run, untraced ? [UNTRACED] : []);
  });
}

test('customHeadersHelper: host-managed launches skip header-only reads and still mask stored credentials',
  { timeout: 15_000 }, async (t) => {
    const home = await temporaryDirectory(t);
    const secret = 'fake-host-managed-store-secret-0001';
    await writeFiles(home, {
      'policy/managed-settings.json': { ...policy, env: { ANTHROPIC_AUTH_TOKEN: secret } },
    });
    await withSlowSettings(join(home, 'policy/managed-settings.d/10-other.json'), async () => {
      const run = await ambientTurn(t, `ordinary ${secret}`, home, {
        CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy'),
      }, { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '0' }, { limits: { credentialReadMs: 600 } }, rotating);
      assert.equal(assistantText(run.text), `ordinary ${PLACEHOLDER}`);
      assert.ok(!JSON.stringify(run).includes(secret));
      checkProtection(run, []);
      assert.ok(!run.warnings.includes('claude_code_credentials_unsettled'));
      assert.ok(!reasons(run.diagnostics).includes('claude_code_credentials_unsettled'));
    });
  });

test('customHeadersHelper: a conclusive source list releases pending header reads without skipping stored credentials',
  { timeout: 15_000 }, async (t) => {
    const home = await temporaryDirectory(t);
    const secret = 'fake-source-list-store-secret-0001';
    await writeFiles(home, {
      'policy/managed-settings.json': { ...policy, env: { ANTHROPIC_AUTH_TOKEN: secret } },
    });
    const env = { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy') };
    await withSlowSettings(join(home, 'policy/managed-settings.d/10-slow.json'), async () => {
      for (const sources of [[], loadedPolicy('file')]) {
        const run = await ambientTurn(t, `ordinary ${secret}`, home, env, {}, { limits: { credentialReadMs: 600 } }, {}, { sources });
        assert.equal(assistantText(run.text), `ordinary ${PLACEHOLDER}`);
        assert.ok(!JSON.stringify(run).includes(secret));
        checkProtection(run, []);
        assert.ok(!run.warnings.includes('claude_code_credentials_unsettled'));
        assert.ok(!reasons(run.diagnostics).includes('claude_code_credentials_unsettled'));
      }
    });
  });

test('customHeadersHelper: a conclusive source list dismisses only header file errors', async (t) => {
  const home = await temporaryDirectory(t);
  const env = { CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy') };
  const unsettled = async (sources?: readonly Record<string, unknown>[]) => {
    const run = await ambientTurn(t, 'ordinary text', home, env, {}, {}, {}, { sources });
    return reasons(run.diagnostics).includes('claude_code_credentials_unsettled');
  };
  await writeFiles(home, { 'policy/managed-settings.d/10-broken.json': '{' });
  assert.equal(await unsettled([]), false);
  assert.equal(await unsettled(), true);
  assert.equal(await unsettled(loadedPolicy('remote')), true);
  await writeFiles(home, { 'policy/managed-settings.json': '{' });
  assert.equal(await unsettled([]), true);
});

test('customHeadersHelper: a stalled drop-in leaves stored credentials and the base gateway protected on the first turn',
  { timeout: 30_000 }, async (t) => {
    const home = await temporaryDirectory(t);
    const secret = 'fake-deadline-store-secret-0001';
    await writeFiles(home, {
      'policy/managed-settings.json': { ...policy, forceLoginGatewayUrl: 'https://gateway.fixture.invalid' },
      'session/credentials': `[default]\naws_access_key_id = AKIAFAKEDEADLINE0001\naws_secret_access_key = ${secret}\n`,
    });
    await withSlowSettings(join(home, 'policy/managed-settings.d/10-other.json'), async () => {
      // Only the settings reply names the store, so the version probe cannot mask a stalled read.
      const settingsEnv = { ...fixed.env, AWS_SHARED_CREDENTIALS_FILE: join(home, 'session/credentials') };
      const run = await ambientTurn(t, `ordinary ${secret}`, home, {
        ...BEDROCK, AWS_EC2_METADATA_DISABLED: 'true', CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy'),
      }, settingsEnv, { limits: { credentialReadMs: 500 } }, {}, {
        sources: [{ source: 'policySettings', policyOrigin: 'remote', settings: fixed }],
      });
      assert.deepEqual({ text: assistantText(run.text), warned: run.warned, diagnostics: run.untraced },
        { text: `ordinary ${PLACEHOLDER}`, warned: true, diagnostics: 1 });
      assert.ok(!JSON.stringify(run).includes(secret));
    });
  });

test('customHeadersHelper: a managed drop-in warns when only getSettings fails', async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { 'policy/managed-settings.d/10-gateway.json': policy });
  const run = await ambientTurn(t, 'ordinary text', home, {
    CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy'),
  }, {}, {}, {}, {
    sdk: { holdReads: (action) => action === 'getSettings' ? Promise.reject(new Error('No settings reply')) : undefined },
  });
  checkProtection(run, [UNTRACED]);
});

test('customHeadersHelper: a missing settings reply leaves the user file authoritative', async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/settings.json': rotating });
  const run = await ambientTurn(t, 'ordinary text', home, {}, {}, {}, {}, {
    sdk: { holdReads: (action) => action === 'getSettings' ? Promise.reject(new Error('No settings reply')) : undefined },
  });
  checkProtection(run, [UNTRACED]);
});

for (const [variable, path, file] of [
  ['CLAUDE_CODE_MANAGED_SETTINGS_PATH', 'policy', 'policy/managed-settings.json'],
  ['CLAUDE_CODE_REMOTE_SETTINGS_PATH', 'remote.json', 'remote.json'],
]) {
  test(`customHeadersHelper: unused ${variable} cannot suppress the warning after getSettings fails`, async (t) => {
    const home = await temporaryDirectory(t);
    await writeFiles(home, { '.claude/settings.json': rotating, [file]: fixed });
    const run = await ambientTurn(t, 'ordinary text', home, { [variable]: join(home, path) }, {}, {}, {}, {
      sdk: { holdReads: (action) => action === 'getSettings' ? Promise.reject(new Error('No settings reply')) : undefined },
    });
    checkProtection(run, [UNTRACED]);
  });
}

test('customHeadersHelper: late effective settings preserve the earlier missing MCP report warning', async (t) => {
  const settings = gate(true);
  t.after(() => settings.release());
  let firstStatus = true;
  const run = await ambientTurn(t, 'ordinary text', await temporaryDirectory(t), {}, {}, { limits: { credentialReadMs: 500 } }, policy, {
    sdk: { holdReads(action) {
      if (action === 'mcpServerStatus' && firstStatus) {
        firstStatus = false;
        return Promise.reject(new Error('No status reply'));
      }
      return settings.holdReads(action);
    } },
    async afterOpen(diagnostics) {
      assert.ok(reasons(diagnostics).includes(UNREPORTED));
      assert.ok(!reasons(diagnostics).includes(UNTRACED));
      settings.release();
      await until(() => reasons(diagnostics).includes(UNTRACED));
    },
  });
  checkProtection(run, [UNREPORTED, UNTRACED]);
});

test('customHeadersHelper: a pending MCP reply cannot delay a known settings warning', async (t) => {
  const status = Promise.withResolvers<void>();
  t.after(() => status.resolve());
  try {
    const run = await ambientTurn(t, 'ordinary text', await temporaryDirectory(t), {}, {}, { limits: { credentialReadMs: 500 } }, policy, {
      sdk: { holdReads: (action) => action === 'mcpServerStatus' ? status.promise : undefined },
    });
    checkProtection(run, [UNTRACED, UNREPORTED]);
  } finally {
    status.resolve();
  }
});

test('customHeadersHelper: a settings timeout falls back to the user file for the first turn', async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/settings.json': rotating, 'policy/managed-settings.json': fixed });
  const settings = gate(true);
  t.after(() => settings.release());
  try {
    const run = await ambientTurn(t, 'ordinary text', home, {
      CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(home, 'policy'),
    }, {}, { limits: { credentialReadMs: 500 } }, {}, { sdk: settings });
    checkProtection(run, [UNTRACED]);
  } finally {
    settings.release();
  }
});

for (const scenario of ['reported policy', 'user file at the deadline', 'suppressed user file'] as const) {
  test(`customHeadersHelper: ${scenario} with an unrelated file stalled`, { timeout: 30_000 }, async (t) => {
    const fromDisk = scenario !== 'reported policy';
    const suppressed = scenario === 'suppressed user file';
    const settings = gate(fromDisk && !suppressed);
    const sources = fromDisk ? [{ source: 'userSettings', settings: rotating }, { source: 'policySettings', settings: fixed }]
      : [{ source: 'policySettings', settings: policy }];
    const fixture = echoing('ordinary text', suppressed ? fixed.env : {}, fromDisk ? rotating : policy, sources);
    const { instance, directory, diagnostics } = await openTestInstance(t, [fixture], { limits: { credentialReadMs: 500 } }, settings);
    if (fromDisk) await writeFiles(directory, { '.claude/settings.json': rotating });
    const project = join(directory, 'project');
    try {
      await withSlowSettings(join(project, '.claude', 'settings.local.json'), async () => {
        const { session } = await openTestSession(instance, project);
        try {
          const atOpen = reasons(diagnostics).filter((reason) => reason === UNTRACED);
          const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
          const expected = suppressed ? [] : [UNTRACED];
          assert.deepEqual(atOpen, expected, 'decision made before handing out the session');
          assert.deepEqual(turn.events.map(code).filter((reason) => reason === UNTRACED), expected);
          assert.deepEqual(reasons(diagnostics).filter((reason) => reason === UNTRACED), expected);
          assert.doesNotMatch(JSON.stringify([turn.outputs, diagnostics]), /rotate-headers|policy-headers|static-fixture-value/);
        } finally {
          await session.close({ reason: 'shutdown' });
        }
      });
    } finally {
      settings.release();
    }
  });
}

for (const scenario of ['global', 'reported global', 'pending MCP', 'reported user', 'launch override'] as const) {
  test(`customHeadersHelper: only the launching host establishes provider management with ${scenario}`, { timeout: 15_000 }, async (t) => {
    const home = await temporaryDirectory(t);
    const host = { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' };
    const launched = scenario === 'launch override';
    const reported = scenario === 'reported user';
    const user = { ...rotating, ...(reported && { env: host }) };
    await writeFiles(home, {
      '.claude/settings.json': user,
      ...(!launched && !reported && { '.claude/.claude.json': { env: host } }),
    });
    const status = Promise.withResolvers<void>();
    try {
      const run = await ambientTurn(t, 'ordinary text', home, launched ? host : {},
        launched ? { CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '0' } : reported ? host : {}, { limits: { credentialReadMs: 600 } }, rotating, {
          ...(scenario !== 'global' && scenario !== 'pending MCP' && { sources: [{ source: 'userSettings', settings: user }] }),
          sdk: { holdReads: (action) => scenario === 'pending MCP' && action === 'mcpServerStatus' ? status.promise : undefined },
        });
      checkProtection(run, launched ? [] : scenario === 'pending MCP' ? [UNTRACED, UNREPORTED] : [UNTRACED]);
    } finally {
      status.resolve();
    }
  });
}
