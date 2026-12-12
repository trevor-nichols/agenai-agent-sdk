// ------------------------------------------------------------------------------------------------
//                configurationPermissionProfiles.test.ts - Codex's named permission profiles as a configuration field - Dependencies: recorded app-server
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import type { AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { CodexJsonObject, CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess } from '../src/testing/index.js';
import {
  applySelection,
  codexInstance,
  continueSession,
  FRESH_THREAD_SETTINGS,
  nativeKeys,
  openSession,
  runTurn,
  warnings,
  type EffectiveConfigurationFixture,
} from './support/effectiveConfigurationInstance.js';
import { codexSessionInput } from './support/codexHarness.js';
import { createProbedCodexInstance, materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import type { CodexRecordedAnswerSource } from './support/recordedAppServer.js';
import { codexCatalogConfiguration, codexTestConfiguration } from './support/testConfiguration.js';

const LIST = 'permissionProfile/list';
const OTHER_FIELDS = ['approval_policy', 'approvals_reviewer', 'model', 'reasoning_effort', 'sandbox_mode'];
const MODEL_OPTIONS = CODEX_EFFECTIVE_CONFIGURATION.modelList.data.length + 1;

const options = (catalog: AgentConfigurationCatalog, key = 'permission_profile') => {
  const found = catalog.fields.find((candidate) => candidate.key === key);
  return found?.fieldKind === 'single_select' ? found.options : undefined;
};
const optionIds = (catalog: AgentConfigurationCatalog, key?: string) => options(catalog, key)?.map(({ optionId }) => optionId);
const assertOffered = (catalog: AgentConfigurationCatalog, key: string, optionId: string) =>
  assert.ok(optionIds(catalog, key)?.includes(optionId), `the catalog offers ${key} ${optionId}`);
const profile = (id: string, allowed = true, description: string | null = null) => ({ id, description, allowed });
const page = (data: readonly CodexJsonObject[], nextCursor: string | null = null) => ({ result: { data, nextCursor } });
const config = (values: CodexJsonObject): CodexJsonValue =>
  ({ config: { ...CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config, ...values }, origins: {} });

/** Each probe's `permissionProfile/list` params, in order; every probe reads the same pages. */
function assertListReads(fixture: EffectiveConfigurationFixture, expected: readonly CodexJsonObject[]) {
  const reads = fixture.probes.map(({ sentMessages }) =>
    sentMessages.flatMap((message) => 'method' in message && message.method === LIST ? [message.params] : []));
  assert.ok(reads.some((probe) => probe.length > 0));
  for (const probe of reads.filter((each) => each.length > 0)) assert.deepEqual(probe, expected);
}

const listing = (t: TestContext, answer: CodexRecordedAnswerSource) =>
  codexInstance(t, 'unset', FRESH_THREAD_SETTINGS, { probeAnswers: { [LIST]: answer } });

const SESSION_METHODS = ['thread/start', 'thread/resume', 'thread/fork', 'turn/start'];
const TRAFFIC_METHODS = [...SESSION_METHODS, 'thread/settings/update'];
/** What each opening, turn and settings update sent: the method, its `permissions` and its `sandbox`. */
const traffic = (fixture: EffectiveConfigurationFixture) => fixture.requests
  .filter(({ method }) => TRAFFIC_METHODS.includes(method))
  .map(({ method, params }) => [method, params?.permissions, params?.sandbox]);

// ------------------------------------------------------------------------------------------------
//                Field And Options
// ------------------------------------------------------------------------------------------------

test("the field offers Codex default and each profile the running Codex lists, by Codex's own id", async (t) => {
  const fixture = await codexInstance(t, 'unset');
  assert.deepEqual(fixture.catalog.fields.find(({ key }) => key === 'permission_profile'), {
    key: 'permission_profile', revision: 1, label: 'Permission profile',
    description: 'The named Codex permissions profile for subsequent turns, from the profiles the installed Codex allows '
      + '(Codex permissions). Codex does not combine a profile with a sandbox mode.',
    scope: 'session', applicationTiming: 'immediate', mutable: true, fieldKind: 'single_select', currentValue: 'codex-default',
    options: [
      { optionId: ':danger-full-access', label: ':danger-full-access' },
      { optionId: ':read-only', label: ':read-only' },
      { optionId: ':workspace', label: ':workspace' },
      { optionId: 'codex-default', label: 'Codex default', description: "Codex chooses this setting from the user's Codex configuration or its own defaults." },
    ],
  });
  assertListReads(fixture, [{ cwd: fixture.workingDirectory, limit: 100 }]);
});

test('every page is read, and a profile Codex does not allow, or whose id is not a valid option id, is not offered', async (t) => {
  const fixture = await listing(t, (params) => params.cursor === undefined
    ? page([profile(':read-only'), profile('locked', false, 'Denied by the administrator.'), profile(' padded')], 'page-2')
    : page([profile(':workspace'), profile('Équipe dev', true, 'Team profile:\nwrites only src.'), { id: 'unsaid', description: null }]));
  assertListReads(fixture, [{ cwd: fixture.workingDirectory, limit: 100 }, { cwd: fixture.workingDirectory, limit: 100, cursor: 'page-2' }]);
  assert.deepEqual(options(fixture.catalog)?.filter(({ optionId }) => optionId !== 'codex-default'), [
    { optionId: ':read-only', label: ':read-only' },
    { optionId: ':workspace', label: ':workspace' },
    { optionId: 'Équipe dev', label: 'Équipe dev', description: 'Team profile:\nwrites only src.' },
  ]);
});

test("reading stops at a repeated cursor, and Codex's order decides which profiles fit the option limit", async (t) => {
  await t.test('repeated cursor', async (t) => {
    const fixture = await listing(t, () => page([profile(':workspace')], 'again'));
    assertListReads(fixture, [{ cwd: fixture.workingDirectory, limit: 100 }, { cwd: fixture.workingDirectory, limit: 100, cursor: 'again' }]);
    assert.deepEqual(optionIds(fixture.catalog), [':workspace', 'codex-default']);
  });
  await t.test('option limit', async (t) => {
    const ids = Array.from({ length: 120 }, (_, index) => `p-${String(119 - index).padStart(3, '0')}`);
    const fixture = await listing(t, () => page(ids.map((id) => profile(id)), 'more'));
    assertListReads(fixture, [{ cwd: fixture.workingDirectory, limit: 100 }]);
    assert.deepEqual(optionIds(fixture.catalog), ['codex-default', ...ids.slice(0, 99).sort()]);
  });
});

test('a Codex without permissionProfile/list has no field; any other refusal offers only Codex default', async (t) => {
  for (const [code, message] of [
    [-32601, 'Method not found'],
    [-32600, 'Invalid request: unknown variant `permissionProfile/list`, expected one of `initialize`, `model/list`'],
  ] as const) {
    await t.test(message, async (t) => {
      const fixture = await listing(t, { error: { code, message } });
      assert.deepEqual(fixture.catalog.fields.map(({ key }) => key), OTHER_FIELDS);
      assert.equal(optionIds(fixture.catalog, 'model')?.length, MODEL_OPTIONS);
    });
  }
  await t.test('ordinary refusal', async (t) => {
    const fixture = await listing(t, { error: { code: -32603, message: 'profiles are unavailable' } });
    assert.deepEqual(fixture.catalog.fields.map(({ key }) => key), [...OTHER_FIELDS.slice(0, 3), 'permission_profile', ...OTHER_FIELDS.slice(3)]);
    assert.deepEqual(optionIds(fixture.catalog), ['codex-default']);
    assert.equal(optionIds(fixture.catalog, 'model')?.length, MODEL_OPTIONS);
  });
});

test('profile identifiers stay verbatim and descriptions pass the display policy once', async () => {
  const marking: ProviderDisplayPolicy = (value, { kind }) => (kind === 'identity' ? value : `${value}·`);
  const harness = await createProbedCodexInstance({
    session: () => createScriptedCodexProcess([], () => undefined),
    probeAnswers: { [LIST]: { data: [profile('team', true, 'Team profile.')], nextCursor: null } },
    options: { displayPolicy: marking },
  });
  try {
    const catalog = await harness.instance.configuration!.listConfiguration();
    assert.deepEqual(options(catalog)?.find(({ optionId }) => optionId === 'team'), { optionId: 'team', label: 'team', description: 'Team profile.·' });
  } finally {
    await harness.dispose();
  }
});

// ------------------------------------------------------------------------------------------------
//                Sessions
// ------------------------------------------------------------------------------------------------

test("a chosen profile reaches Codex as Codex's own id on thread start, resume, fork and turn start, without a sandbox", async (t) => {
  const fixture = await listing(t, page([profile('Équipe dev')]));
  const configuration = codexCatalogConfiguration(fixture.catalog, 'codex-profiles', { permission_profile: 'Équipe dev' });
  const source = await openSession(fixture, configuration, 'source');
  await runTurn(source, 'source-turn');
  await source.close({ reason: 'other' });
  for (const continuation of ['resume', 'fork'] as const) {
    const session = await continueSession(fixture, continuation, configuration, continuation);
    await runTurn(session, `${continuation}-turn`);
    await session.close({ reason: 'other' });
  }
  const sent = fixture.requests.filter(({ method }) => SESSION_METHODS.includes(method));
  assert.deepEqual(sent.map(({ method, params }) => [method, nativeKeys(params ?? {}), params?.permissions]), [
    'thread/start', 'turn/start', 'thread/resume', 'turn/start', 'thread/fork', 'turn/start',
  ].map((method) => [method, ['permissions'], 'Équipe dev']));
});

test('returning to Codex default sends the profile Codex reported for the thread back once', async (t) => {
  const fixture = await codexInstance(t, 'unset', { ...FRESH_THREAD_SETTINGS, activePermissionProfile: { id: ':read-only', extends: null } });
  assertOffered(fixture.catalog, 'permission_profile', ':workspace');
  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-profiles'), 'restore');
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, 'restore-1');
  await applySelection(session, 'permission_profile', ':workspace');
  await runTurn(session, 'restore-2');
  await applySelection(session, 'permission_profile', 'codex-default');
  const restored = await runTurn(session, 'restore-3');
  await runTurn(session, 'restore-4');
  // A profile travels on turn/start: the choice and its return each ride on the next turn, with no new Codex.
  assert.deepEqual(traffic(fixture), [
    ['thread/start', undefined, undefined], ['turn/start', undefined, undefined],
    ['turn/start', ':workspace', undefined], ['turn/start', ':read-only', undefined], ['turn/start', undefined, undefined],
  ]);
  assert.deepEqual(warnings(restored), []);
});

// Codex default's value goes with the next turn, or, for a sandbox mode, which only an opening carries, the next resume.
const onTurn = (profile: string) => [['turn/start', profile, undefined]] as const;
const resumed = (profile: string | undefined, sandbox: string | undefined) => [['thread/resume', profile, sandbox], ['turn/start', undefined, undefined]] as const;
const plain = [['turn/start', undefined, undefined]] as const;

test("otherwise Codex default restores Codex's configured value of the setting, else of the other, else says the thread keeps it", async (t) => {
  for (const [name, configRead, chosen, restoring, said] of [
    ['configured profile', config({ default_permissions: ':workspace' }), ['permission_profile', ':danger-full-access'], onTurn(':workspace'), []],
    ['configured sandbox mode', config({ default_permissions: ':workspace', sandbox_mode: 'read-only' }),
      ['permission_profile', ':danger-full-access'], resumed(undefined, 'read-only'), []],
    ['neither', config({}), ['permission_profile', ':danger-full-access'], plain, [['codex_default_not_restored',
      "Codex's own permission profile for this thread is unknown, so the thread keeps :danger-full-access until another value is chosen."]]],
    ['sandbox mode, configured profile', config({ default_permissions: ':workspace' }), ['sandbox_mode', 'read-only'], onTurn(':workspace'), []],
  ] as const) {
    await t.test(name, async (t) => {
      const fixture = await codexInstance(t, 'unset', FRESH_THREAD_SETTINGS, { configRead });
      assertOffered(fixture.catalog, 'permission_profile', 'codex-default');
      const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-profiles', { [chosen[0]]: chosen[1] }), 'configured');
      t.after(() => session.close({ reason: 'other' }));
      await runTurn(session, 'configured-1');
      await applySelection(session, chosen[0], 'codex-default');
      const events = await runTurn(session, 'configured-2');
      assert.deepEqual(traffic(fixture).slice(2), restoring);
      assert.deepEqual(warnings(events), said);
    });
  }
});

test('a chosen profile or sandbox mode replaces the other, so Codex default for the other sends nothing and says nothing', async (t) => {
  const fixture = await codexInstance(t, 'unset');
  assertOffered(fixture.catalog, 'permission_profile', ':workspace');
  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-profiles', { sandbox_mode: 'workspace-write' }), 'pair');
  t.after(() => session.close({ reason: 'other' }));
  const said = [await runTurn(session, 'pair-1')];
  await applySelection(session, 'sandbox_mode', 'codex-default');
  await applySelection(session, 'permission_profile', ':workspace');
  said.push(await runTurn(session, 'pair-2'));
  await applySelection(session, 'permission_profile', 'codex-default');
  await applySelection(session, 'sandbox_mode', 'danger-full-access');
  said.push(await runTurn(session, 'pair-3'));
  await applySelection(session, 'sandbox_mode', 'codex-default');
  said.push(await runTurn(session, 'pair-4'));
  // A profile rides on the next turn; a sandbox mode only on a resume, the one selection that opens a new Codex.
  assert.deepEqual(traffic(fixture), [
    ['thread/start', undefined, 'workspace-write'], ['turn/start', undefined, undefined],
    ['turn/start', ':workspace', undefined],
    ['thread/resume', undefined, 'danger-full-access'], ['turn/start', undefined, undefined],
    ['turn/start', undefined, undefined],
  ]);
  assert.deepEqual(said.map(warnings), [[], [], [], [['codex_default_not_restored',
    "Codex's own sandbox mode for this thread is unknown, so the thread keeps Full access until another value is chosen."]]]);
});

test('after a profile whose receipt was lost, Codex default restores the profile alone, never with a sandbox mode', async (t) => {
  const harness = await materializeProbedCodexInstance({
    session: () => createScriptedCodexProcess([], (message, codex) => {
      if (!('id' in message) || !('method' in message)) return;
      // The turn carrying the profile is written and never answered: its receipt is lost.
      if (message.method === 'turn/start' && message.params?.permissions === ':workspace') return codex.exit(1);
      const turn = { id: `turn-lost-${message.id}`, items: [], status: 'inProgress' };
      codex.push({ id: message.id, result: message.method === 'thread/start'
        ? { thread: { id: 'thread-lost' }, sandbox: { type: 'readOnly', networkAccess: false }, activePermissionProfile: { id: ':read-only', extends: null } }
        : message.method === 'thread/resume' ? { thread: { id: 'thread-lost' } }
          : message.method === 'turn/start' ? { turn } : message.method === 'config/read' ? config({}) : {} });
      if (message.method !== 'turn/start') return;
      codex.push({ method: 'turn/started', params: { threadId: 'thread-lost', turn } });
      codex.push({ method: 'turn/completed', params: { threadId: 'thread-lost', turn: { ...turn, status: 'completed' } } });
    }),
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('codex-profiles-lost'), onBindingCreated() {},
  });
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, 'lost-1');
  await applySelection(session, 'sandbox_mode', 'workspace-write');
  await runTurn(session, 'lost-2');
  await applySelection(session, 'sandbox_mode', 'codex-default');
  await applySelection(session, 'permission_profile', ':workspace');
  await assert.rejects(runTurn(session, 'lost-3'));
  await applySelection(session, 'permission_profile', 'codex-default');
  await runTurn(session, 'lost-4');
  const resumed = harness.sessions.flatMap(({ sentMessages }) => sentMessages)
    .flatMap((message) => 'method' in message && message.method === 'thread/resume' ? [[message.params?.permissions, message.params?.sandbox]] : []);
  assert.deepEqual(resumed, [[undefined, 'workspace-write'], [':read-only', undefined]]);
});

test('a profile together with a sandbox mode is refused definitively before Codex is sent anything', async (t) => {
  const refused = {
    name: 'CodexUnsupportedError',
    agentError: {
      category: 'invalid_request', code: 'codex_permission_profile_with_sandbox_mode', recovery: { kind: 'none' },
      message: 'Codex cannot combine a permission profile with a sandbox mode; return one of them to Codex default.',
    },
  };
  const fixture = await codexInstance(t, 'unset');
  const both = codexCatalogConfiguration(fixture.catalog, 'codex-profiles', { permission_profile: ':workspace', sandbox_mode: 'read-only' });
  await assert.rejects(openSession(fixture, both, 'opening'), refused);
  assert.deepEqual(fixture.requests, []);

  const session = await openSession(fixture, codexCatalogConfiguration(fixture.catalog, 'codex-profiles', { sandbox_mode: 'read-only' }), 'applying');
  t.after(() => session.close({ reason: 'other' }));
  await runTurn(session, 'applying-1');
  await assert.rejects(applySelection(session, 'permission_profile', ':workspace'), refused);
  await runTurn(session, 'applying-2');
  assert.deepEqual(traffic(fixture), [['thread/start', undefined, 'read-only'], ['turn/start', undefined, undefined], ['turn/start', undefined, undefined]]);
  assert.equal(session.configuration.kind === 'selectable'
    && (await session.configuration.listConfiguration()).fields.find(({ key }) => key === 'permission_profile')?.currentValue, 'codex-default');
});
