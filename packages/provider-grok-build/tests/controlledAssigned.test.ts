// ------------------------------------------------------------------------------------------------
//                controlledAssigned.test.ts - Fresh provider-assigned Grok sessions through the public ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { GROK_BUILD_PROVIDER_KEY, parseGrokBuildControlReceipt } from '../src/index.js';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '../src/node/index.js';
import { createScriptedGrokBuildProcess, grokBuildConfigOption, type GrokBuildJson as Json } from '../src/testing/index.js';
import { testControlledLaunchOptions } from './support/controlledLaunchOptions.js';
import { testControlledSandbox } from './support/controlledSandbox.js';
import { setupTrialProfile } from './support/controlledSettings.js';
import { testControlledSources, type SourceTest } from './support/controlledSources.js';
import { testControlledInstructions } from './support/controlledInstructions.js';
import { installControlledProbe, testControlledUpdatePolicy, type UpdateTrial } from './support/controlledUpdatePolicy.js';
import { testControlledWebSettings } from './support/controlledWebSettings.js';
import { done, drain, grokAnswers } from './support/grokBuildRequestTestSupport.js';

const sessionIdentity = 'provider-assigned';
const model = 'grok-test';
const effort = 'effort-low';
const wireEffort = 'low';
const selection = { sessionIdentity, model, effort } as const;
const required = ['sessionIdentity', 'model', 'samplingModel', 'effort'] as const;
const list = '_x.ai/sessions/list';
const info = '_x.ai/session/info';
const threshold = 'autoCompactThresholdPercent';
const configOptions = [grokBuildConfigOption('model', model), grokBuildConfigOption('reasoning_effort', effort)];
const catalog = {
  currentModelId: model, _meta: { acceptsUnlistedModelIds: true },
  availableModels: [{ modelId: model, name: model, _meta: {
    supportsReasoningEffort: true, reasoningEffort: wireEffort,
    reasoningEfforts: [{ id: effort, value: wireEffort, default: true }],
  } }],
};
const empty = { result: { sessions: [] } };
const heldPrompts = { state: 'reported', queued: [], received: [] };
type Row = Record<string, Json>;
type Trial = UpdateTrial & SourceTest & {
  probeBefore?: (resident: Row) => Row;
  before?: (resident: Row) => Row;
  id?: 'probe' | 'protocol' | 'invalid' | 'missing';
  meta?: Row;
  detail?: Row;
  omitDetailModel?: boolean;
  idle?: Row;
  omitQueue?: boolean;
  roster?: (resident: Row) => Row;
  early?: 'permission' | 'trust';
  startupCatalog?: Row;
  finalResident?: Row;
  finalIdle?: Row;
  stale?: boolean;
};

async function discover(t: TestContext, trial: Trial, mode: 'reserved' | 'omitted' | 'provider-assigned' = sessionIdentity) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-assigned-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homePath = join(root, 'state');
  const cwd = join(root, 'trial');
  mkdirSync(homePath, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  if (trial.sources) trial = { ...trial, ...trial.sources.setup(root) };
  const { profile, checkProfile, missing } = setupTrialProfile(homePath, cwd, trial);
  const binaryPath = join(root, 'grok');
  const probes = installControlledProbe(binaryPath, trial);

  const instanceId = parseAgentInstanceId('assigned-grok');
  const sessionId = parseAgentSessionId(randomUUID());
  let probeId: string = randomUUID();
  const nativeId = trial.id === 'probe' ? probeId : trial.id === 'protocol' ? sessionId
    : trial.id === 'invalid' ? '00000000-0000-1000-8000-000000000000' : randomUUID();
  let approval: ReturnType<GrokBuildControlledProviderOptions['readApproval']> = null;
  let created = false;
  let final = false;
  let processNumber = 0;
  let reportedThreshold: number | undefined;
  const methodId = trial.apiKey ? 'xai.api_key' : 'cached_token';
  const peer = createScriptedGrokBuildProcess({
    initialize: () => ({
      protocolVersion: 1, authMethods: [{ id: methodId, name: 'Scripted' }],
      ...(trial.fault !== 'missing ACP version' && { _meta: { agentVersion: '2.0.31' } }),
      ...(trial.fault === (processNumber === 1 ? 'probe version conflict' : 'trial version conflict')
        && { agentInfo: { name: 'Grok', version: '1.0.122' } }),
      agentCapabilities: { sessionCapabilities: { close: {} } },
    }),
    onRequest({ method, params }, notify, request): Json | undefined {
      if (method === 'initialize') {
        processNumber++;
        created = false;
      }
      const probe = processNumber === 1;
      if (probe && trial.reserved && method === 'session/new') {
        const reserved = ((params as Row)._meta as Row).sessionId;
        assert.ok(typeof reserved === 'string');
        probeId = reserved;
      }
      const id = probe ? probeId : nativeId;
      const resident = { sessionId: id, cwd, origin: { kind: 'local' }, resident: true, activity: 'idle',
        modelId: model, reasoningEffort: wireEffort };
      if (trial.sources && method && /^_x\.ai\/(plugins|skills|hooks|mcp)\/list$/u.test(method)) {
        return trial.sources.list(method, probe, final, id);
      }
      switch (method) {
        case '_x.ai/auth/info': return trial.apiKey ? { methodId } : { methodId, principalId: 'scripted' };
        case list:
          if (!created) return (probe ? trial.probeBefore : trial.before)?.(resident) ?? empty;
          if (!probe && !final && trial.roster) return trial.roster(resident);
          if (final && trial.withdraw) approval = null;
          if (final) trial.beforeInput?.(profile);
          return { result: { sessions: [{ ...resident, ...(final && trial.finalResident) }] } };
        case 'session/new': {
          created = true;
          trial.onNewSession?.({ homePath, cwd, id, probe });
          if (mode === sessionIdentity) notify('_x.ai/models/update', probe ? catalog : trial.startupCatalog ?? catalog);
          if (!probe && trial.early === 'permission') void request('session/request_permission', {
            sessionId: id, toolCall: { toolCallId: 'edit', title: 'Edit', kind: 'edit' },
            options: [{ kind: 'allow_once', name: 'Allow', optionId: 'yes' }, { kind: 'reject_once', name: 'Deny', optionId: 'no' }],
          });
          if (!probe && trial.early === 'trust') void request('_x.ai/folder_trust/request', {
            sessionId: id, cwd, workspace: cwd, configKinds: ['hooks'],
          });
          const detail = { sessionId: id, cwd, ...((probe || !trial.omitDetailModel) && { currentModelId: model }),
            ...(!probe && trial.detail) };
          return {
            ...(probe || trial.id !== 'missing' ? { sessionId: id } : {}), configOptions,
            _meta: { currentWorkingDirectory: cwd, 'x.ai/sessionDetail': detail, ...(!probe && trial.meta) },
          };
        }
        case info:
          if (final && trial.stale) notify('session/update', { sessionId: id, update: {
            sessionUpdate: 'config_option_update', configOptions,
          } });
          return { result: { sessionId: id, cwd, turnIndex: 0, model,
            context: { toolCallCount: 0, ...(reportedThreshold !== undefined && { autoCompactThresholdPercent: reportedThreshold }) },
            ...((probe || !trial.omitQueue) && { heldPrompts }),
            ...(!probe && (final ? trial.finalIdle : trial.idle)) } };
        case '_x.ai/models/list': return catalog;
        case 'session/set_config_option': return { configOptions };
        case 'session/close': return { _meta: { 'x.ai/closeOutcome': !probe && trial.closeUncertain ? 'unknown' : 'closed' } };
      }
    },
    async onPrompt(turn) { return done(turn); },
  });
  const provider = createGrokBuildControlledProvider({
    version: 1, env: { HOME: root }, binaryPath, homePath, clientInfo: { name: 'test', version: '1' },
    credentials: trial.apiKey ? { apiKey: randomUUID() } : 'harness-login',
    readAuthority: () => trial.fault === 'denied' ? null : 'account-one',
    ...(trial.noAutoUpdate && { noAutoUpdate: true }),
    ...(trial.sandbox && { sandbox: trial.sandbox }),
    ...(trial.approvedSettings && { approvedSettings: trial.approvedSettings }),
    processFactory(input) {
      reportedThreshold = checkProfile(input.env.GROK_HOME, peer.launches.length === 0);
      const child = peer.processFactory(input);
      return trial.sandbox ? { ...child, pid: 100 + peer.launches.length, stderrBytes: () => trial.warning ? 1 : 0 } : child;
    },
    ...(mode !== 'omitted' && { sessionIdentity: mode }),
    readApproval(scope) {
      return scope.instanceId === instanceId && scope.workingDirectory === cwd && scope.sessionId === sessionId ? approval : null;
    },
  });
  const instance = await provider.driver.materialize({ instanceId, providerKey: GROK_BUILD_PROVIDER_KEY, driverConfiguration: {} });
  const discovery = await provider.discover({ instanceId, workingDirectory: cwd });
  if (missing) assert.equal(existsSync(profile), false);
  const frames = (method: string) => peer.received.filter(frame => frame.method === method).map(frame => frame.params as Row);
  return { provider, instance, discovery, peer, cwd, sessionId, probeId, nativeId, frames, profile, binaryPath, probes,
    approve(handle: typeof approval) { approval = handle; },
    beforeDispatch() { final = true; },
  };
}

async function prepare(t: TestContext, trial: Trial = {}) {
  const mode = trial.reserved ? 'reserved' : sessionIdentity;
  const fixture = await discover(t, trial, mode);
  const { discovery, sessionId, provider, instance, cwd, frames, probeId } = fixture;
  assert.equal(discovery.kind, 'available', JSON.stringify(discovery));
  assert.equal(discovery.menu.sessionIdentity, mode);
  assert.equal(discovery.menu.noAutoUpdate, trial.noAutoUpdate);
  assert.deepEqual(frames('session/close').map(frame => frame.sessionId), [probeId]);
  const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
  const percent = trial.approvedSettings?.profile?.autoCompactThresholdPercent;
  if (percent !== undefined) assert.equal(discovery.menu.models[0]?.autoCompactThresholdPercent, percent);
  const approved = {
    ...(trial.reserved ? { model, effort, reservationId: fixture.nativeId } : selection),
    ...(trial.noAutoUpdate && { noAutoUpdate: true as const }),
    ...trial.preferences,
    ...(percent !== undefined && { autoCompactThresholdPercent: percent }),
  };
  const identity = trial.reserved ? 'reservationId' : 'sessionIdentity';
  const prepared = provider.prepare({ ...input, selection: approved,
    requireBeforeInput: [identity, 'model', 'samplingModel', 'effort', ...(percent !== undefined ? [threshold] as const : []),
      ...(approved.instructionFiles ? ['instructionFiles'] as const : [])] });
  assert.equal(prepared.kind, 'ready');
  const { launch } = prepared;
  assert.equal(launch.interactionMode, 'default');
  assert.deepEqual(launch.proposal.selection, approved);
  fixture.approve(launch.approval);
  const bindings: string[] = [];
  const onRequest = t.mock.fn(async () => { throw new Error('Unexpected unverified interaction'); });
  t.after(() => assert.equal(onRequest.mock.callCount(), 0));
  const open = async () => instance.adapter.createSession({
    workingDirectory: cwd, sessionId, configuration: launch.sessionConfiguration, interactions: { onRequest },
    onBindingCreated(binding) { bindings.push(binding.conversationId); },
  });
  const receipt = () => parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
  return { ...fixture, open, bindings, launch, receipt };
}

test('assignment must be explicit in both discovery and approval and cannot also require a reservation', async t => {
  const { discovery, sessionId, provider, instance, peer } = await discover(t, {});
  assert.equal(discovery.kind, 'available');
  const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
  const reservationId = randomUUID();
  for (const invalid of [{ model }, { model, reservationId }, { ...selection, reservationId }]) {
    const result = provider.prepare({ ...input, selection: JSON.parse(JSON.stringify(invalid)) });
    assert.equal(result.kind, 'rejected');
    assert.equal(result.receipt.send, 'refused');
  }
  assert.equal(provider.prepare({ ...input, selection, requireBeforeInput: ['reservationId'] }).kind, 'rejected');
  assert.equal(provider.prepare({ ...input, selection, requireBeforeInput: required }).kind, 'ready');
  await instance.dispose();
  assert.equal(peer.launches.length, 1);
});

for (const mode of ['reserved', 'omitted'] as const) {
  test(`a provider rewrite during ${mode} discovery never switches to assignment`, async t => {
    const { discovery, instance, frames, peer } = await discover(t, {}, mode);
    assert.equal(discovery.kind, 'unavailable');
    assert.ok(await instance.dispose());
    assert.equal(frames('session/new').length, 1);
    assert.ok((frames('session/new')[0]!._meta as Row).sessionId);
    assert.equal(frames(list).length, 0);
    assert.equal(frames('session/close').length, 0);
    assert.equal(frames('session/prompt').length, 0);
    assert.equal(peer.terminations.length, 1);
  });
}

const roster = (patch: Row) => (resident: Row) => ({ result: { sessions: [{ ...resident, ...patch }] } });

test('an occupied probe workspace never receives a creation, setting or close request', async t => {
  const { discovery, frames, peer, instance } = await discover(t, { probeBefore: roster({}) });
  assert.equal(discovery.kind, 'unavailable');
  assert.equal(await instance.dispose(), undefined);
  assert.equal(frames(list).length, 1);
  for (const method of ['session/new', 'session/set_config_option', 'session/close', 'session/prompt']) {
    assert.equal(frames(method).length, 0);
  }
  assert.equal(peer.terminations.length, 1);
});

for (const [name, trial] of [
  ['pre-existing session', { before: roster({}) }],
  ['malformed roster', { before: () => ({ result: { sessions: null } }) }],
  ['incomplete roster', { before: () => ({ result: { sessions: [], nextCursor: 'more' } }) }],
  ['reused probe ID', { id: 'probe' }],
  ['application ID', { id: 'protocol' }],
  ['missing ID', { id: 'missing' }],
  ['non-v4 UUID', { id: 'invalid' }],
  ['missing detail', { meta: { 'x.ai/sessionDetail': null } }],
  ['detail ID', { detail: { sessionId: randomUUID() } }],
  ['detail workspace', { detail: { cwd: '/another' } }],
  ['creation workspace', { meta: { currentWorkingDirectory: '/another' } }],
  ['idle ID', { idle: { sessionId: randomUUID() } }],
  ['idle workspace', { idle: { cwd: '/another' } }],
  ['nonzero turn', { idle: { turnIndex: 1 } }],
  ['nonzero tool count', { idle: { context: { toolCallCount: 1 } } }],
  ['missing idle queue', { omitQueue: true }],
  ['unreported idle queue', { idle: { heldPrompts: null } }],
  ['nonempty queue', { idle: { heldPrompts: { ...heldPrompts, received: ['pending'] } } }],
  ['unknown queue state', { idle: { heldPrompts: { ...heldPrompts, state: 'unknown' } } }],
  ['missing received queue', { idle: { heldPrompts: { state: 'reported', queued: [] } } }],
  ['missing queue state', { idle: { heldPrompts: { queued: [], received: [] } } }],
  ['unrecognized queue field', { idle: { heldPrompts: { ...heldPrompts, pending: [] } } }],
  ['missing resident', { roster: () => empty }],
  ['duplicate resident', { roster: row => ({ result: { sessions: [row, row] } }) }],
  ['another resident', { roster: row => ({ result: { sessions: [row, { ...row, sessionId: randomUUID() }] } }) }],
  ['foreign resident', { roster: roster({ sessionId: randomUUID() }) }],
  ['resident workspace', { roster: roster({ cwd: '/another' }) }],
  ['remote origin', { roster: roster({ origin: { kind: 'remote' } }) }],
  ['nonresident', { roster: roster({ resident: false }) }],
  ['busy resident', { roster: roster({ activity: 'running' }) }],
] satisfies [string, Trial][]) {
  test(`unproven assignment refuses input and never closes the candidate — ${name}`, async t => {
    const { instance, open, bindings, receipt, frames, peer, probeId } = await prepare(t, trial);
    await assert.rejects(open);
    const created = !('before' in trial);
    assert.equal(Boolean(await instance.dispose()), created);
    assert.equal(Boolean(await instance.dispose()), created);
    assert.deepEqual(bindings, []);
    const result = receipt();
    assert.equal(result.send, 'refused');
    assert.equal(result.cleanup, created ? 'owed' : 'confirmed');
    assert.equal(result.ids.sessionId, undefined);
    assert.equal(frames('session/new').length, created ? 2 : 1);
    assert.deepEqual(frames('session/close').map(frame => frame.sessionId), [probeId]);
    assert.equal(frames('session/prompt').length, 0);
    assert.equal(peer.terminations.length, 2);
  });
}

const legacyEffort = (id: string) => ({ options: [{ category: 'mode', id, selected: true }] });
const wrongOption = { _meta: { configOptions: [grokBuildConfigOption('model', 'other')] } };
const wrongLegacy = { _meta: { 'x.ai/sessionConfig': legacyEffort('effort-high') } };
const wrongPermission = { _meta: { permissionMode: 'auto' } };
const wrongTurns = { _meta: { turns: 4 } };
const stableCounts = { idle: { turns: 3 }, finalIdle: { turns: 3 } };

for (const [name, trial] of [
  ['early permission request', { early: 'permission' }],
  ['early trust request', { early: 'trust' }],
  ['contradictory startup catalog', { startupCatalog: { ...catalog, _meta: { acceptsUnlistedModelIds: false } } }],
  ['missing session detail model', { omitDetailModel: true }],
  ['inconsistent session model', { detail: { currentModelId: 'other' } }],
  ['wrong roster model', { roster: roster({ modelId: 'other' }) }],
  ['contradictory roster model header', { roster: roster({ _meta: { currentModelId: 'other' } }) }],
  ['contradictory roster effort header', { roster: roster({ _meta: { reasoningEffort: 'high' } }) }],
  ['missing roster effort', { roster: roster({ reasoningEffort: null }) }],
  ['conflicting roster model option', { roster: roster(wrongOption) }],
  ['conflicting legacy roster effort', { roster: roster(wrongLegacy) }],
  ['conflicting roster permission', { preferences: { permissionMode: 'default' }, roster: roster(wrongPermission) }],
  ['conflicting roster turn count', { ...stableCounts, roster: roster(wrongTurns) }],
] satisfies [string, Trial][]) {
  test(`an independently verified session can be closed without publishing a binding — ${name}`, async t => {
    const { instance, open, bindings, receipt, frames, peer, probeId, nativeId } = await prepare(t, trial);
    await assert.rejects(open);
    assert.deepEqual(bindings, []);
    assert.equal(await instance.dispose(), undefined);
    assert.equal(receipt().send, 'refused');
    assert.equal(receipt().cleanup, 'confirmed');
    assert.equal(receipt().ids.sessionId, nativeId);
    assert.equal(frames('session/prompt').length, 0);
    assert.deepEqual(frames('session/close').map(frame => frame.sessionId), [probeId, nativeId]);
    if ('early' in trial) {
      assert.deepEqual(grokAnswers(peer.received), [trial.early === 'permission'
        ? { outcome: { outcome: 'cancelled' } } : { code: -32800, message: 'Request cancelled' }]);
    }
  });
}

async function dispatch(t: TestContext, trial: Trial, allowed: boolean) {
  const { launch, open, beforeDispatch, instance, bindings, receipt, frames, peer, nativeId, probeId, sessionId, probes } = await prepare(t, trial);
  assert.equal(launch.proposal.scope.sessionId, sessionId);
  const session = await open();
  assert.deepEqual(bindings, [nativeId]);
  assert.equal(receipt().ids.sessionId, nativeId);
  assert.equal(receipt().send, 'prepared');
  beforeDispatch();
  const turn = session.startTurn({
    parts: [{ type: 'text', text: 'Trial' }], turnId: parseAgentTurnId('assigned-turn'), interactionMode: launch.interactionMode,
  });
  const events = await drain(turn, () => null);
  assert.equal(events.some(event => event.type === 'turn.completed' && event.payload.outcome === 'completed'), allowed);
  if (trial.closeUncertain) {
    await assert.rejects(async () => instance.dispose());
    await assert.rejects(async () => instance.dispose());
  } else assert.equal(await instance.dispose(), undefined);
  const result = receipt();
  assert.equal(result.send, allowed ? 'settled' : 'refused');
  assert.equal(result.cleanup, trial.closeUncertain ? 'owed' : 'confirmed');
  assert.equal(result.ids.sessionId, nativeId);
  assert.equal(result.observations.some(fact => fact.kind === 'sent' && fact.field === 'reservationId'), !!trial.reserved);
  assert.ok(result.observations.some(fact => fact.kind === 'reported' && fact.timing === 'before_input' && (trial.reserved
    ? fact.field === 'reservationId' && fact.value === nativeId && fact.source === info
    : fact.field === 'sessionIdentity' && fact.value === sessionIdentity && fact.source === list)));
  assert.deepEqual(frames('session/close').map(frame => frame.sessionId), [probeId, nativeId]);
  assert.deepEqual(frames('session/prompt').map(frame => frame.sessionId), allowed ? [nativeId] : []);
  assert.equal(peer.terminations.length, 2);
  return { peer, frames, nativeId, probeId, result, probes };
}

testControlledSandbox(discover, prepare, dispatch, selection);
testControlledLaunchOptions(discover, dispatch, selection);
testControlledUpdatePolicy(discover, prepare, dispatch, selection);
testControlledWebSettings(discover, prepare, dispatch, selection);
testControlledInstructions(discover, prepare, dispatch, selection);
testControlledSources(discover, prepare, dispatch);

test('approval binds the returned UUID, independently verifies both processes and sends one prompt', async t => {
  const { peer, frames, nativeId, probeId, result } = await dispatch(t, {}, true);
  assert.equal(result.observations.some(fact => 'field' in fact && fact.field === threshold), false);
  const [probe, trial] = frames('session/new');
  assert.equal(Object.hasOwn((probe!._meta ?? {}) as Row, 'sessionId'), false);
  assert.deepEqual(trial!._meta, { modelId: model, reasoningEffort: wireEffort });
  assert.deepEqual(frames(info).slice(-2), [{ sessionId: nativeId }, { sessionId: nativeId }]);
  assert.ok(frames('session/set_config_option').every(frame => frame.sessionId === probeId));
  const steps = peer.received.map(frame => frame.method).filter(method =>
    method === list || method === 'session/new' || method === 'session/prompt' || method === 'session/close');
  assert.deepEqual(steps, [list, 'session/new', list, 'session/close', list, 'session/new', list, list, 'session/prompt', 'session/close']);
});

function percentageTrial(reserved: boolean, percent: number, prewritten = false): Trial {
  return {
    reserved, prewritten, preferences: { permissionMode: 'default' },
    approvedSettings: {
      profile: { autoCompactThresholdPercent: percent, ...(prewritten && { disabledPlugins: [] }) },
      project: { disabledPlugins: [] },
    },
  };
}

test('only the approved percentage is selectable and requiring it rules out omission', async t => {
  const { discovery, sessionId, provider, instance, frames, profile } = await discover(t, percentageTrial(false, 0));
  assert.equal(discovery.kind, 'available');
  assert.equal(discovery.menu.models[0]?.autoCompactThresholdPercent, 0);
  const input = { discovery, sessionId, expiresAtMs: Date.now() + 30_000 };
  for (const percent of [-1, 1.5, 101, 65]) {
    const result = provider.prepare({ ...input, selection: { ...selection, autoCompactThresholdPercent: percent } });
    assert.equal(result.kind, 'rejected');
    assert.equal(result.receipt.send, 'refused');
  }
  assert.equal(provider.prepare({ ...input, selection, requireBeforeInput: [threshold] }).kind, 'rejected');
  assert.equal(await instance.dispose(), undefined);
  assert.equal(existsSync(profile), false);
  assert.equal(frames('session/new').length, 1);
  assert.equal(frames('session/prompt').length, 0);
});

for (const reserved of [false, true]) {
  const mode = reserved ? 'reserved' : 'assigned';
  test(`${mode} sessions use the approved percentage in the profile and both idle reads`, async t => {
    for (const percent of [0, 1, 65, 100]) {
      const { result, frames, nativeId } = await dispatch(t, percentageTrial(reserved, percent, percent === 1 || percent === 65), true);
      assert.equal(result.fields.find(row => row.field === threshold)?.outcome, 'matched');
      assert.deepEqual(frames(info).filter(frame => frame.sessionId === nativeId), [{ sessionId: nativeId }, { sessionId: nativeId }]);
      const report = { kind: 'reported', timing: 'before_input', field: threshold, source: info, value: percent };
      assert.deepEqual(result.observations.filter(fact => 'field' in fact && fact.field === threshold), [
        { kind: 'sent', timing: 'before_input', field: threshold, destination: 'session.auto_compact_threshold_percent', value: percent },
        report, report,
      ]);
    }
  });

  test(`${mode} sessions with a missing or changed percentage close without prompting`, async t => {
    const conflicting: Row[] = [{ toolCallCount: 0 }, { toolCallCount: 0, autoCompactThresholdPercent: 1 }];
    for (const context of conflicting) {
      const trial = percentageTrial(reserved, 0);
      const opening = await prepare(t, { ...trial, idle: { context } });
      await assert.rejects(opening.open);
      assert.equal(await opening.instance.dispose(), undefined);
      assert.equal(opening.receipt().send, 'refused');
      assert.equal(opening.receipt().cleanup, 'confirmed');
      assert.deepEqual(opening.bindings, []);
      assert.deepEqual(opening.frames('session/prompt'), []);
      assert.deepEqual(opening.frames('session/close').map(row => row.sessionId), [opening.probeId, opening.nativeId]);

      const { result } = await dispatch(t, { ...trial, finalIdle: { context } }, false);
      assert.equal(result.fields.find(row => row.field === threshold)?.outcome, 'mismatch');
    }
  });
}

test('matching roster options, permission and turn counts at opening and dispatch allow one prompt', async t => {
  const matching = { _meta: { configOptions, 'x.ai/sessionConfig': legacyEffort(effort), permissionMode: 'default', turns: 3 } };
  await dispatch(t, { ...stableCounts, preferences: { permissionMode: 'default' }, roster: roster(matching), finalResident: matching }, true);
});

for (const [name, trial, conflict] of [
  ['changed ID', { finalResident: { sessionId: randomUUID() } }],
  ['changed workspace', { finalResident: { cwd: '/another' } }],
  ['changed model', { finalResident: { modelId: 'other' } }, 'model'],
  ['contradictory roster model header', { finalResident: { _meta: { currentModelId: 'other' } } }, 'model'],
  ['option ID in place of native effort', { finalResident: { reasoningEffort: effort } }, 'effort'],
  ['conflicting roster model option', { finalResident: wrongOption }, 'model'],
  ['conflicting legacy roster effort', { finalResident: wrongLegacy }, 'effort'],
  ['conflicting roster permission', { preferences: { permissionMode: 'default' }, finalResident: wrongPermission }],
  ['conflicting roster turn count', { ...stableCounts, finalResident: wrongTurns }],
  ['active resident', { finalResident: { activity: 'running' } }],
  ['unreported final queue', { finalIdle: { heldPrompts: null } }],
  ['queued input', { finalIdle: { heldPrompts: { ...heldPrompts, queued: ['pending'] } } }],
  ['matching option update during final read', { stale: true }],
  ['consent withdrawn during final roster read', { withdraw: true }],
] satisfies [string, Trial, ('model' | 'effort')?][]) {
  test(`last observation blocks the prompt and preserves verified cleanup — ${name}`, async t => {
    const { result } = await dispatch(t, trial, false);
    if (conflict) {
      assert.equal(result.fields.find(row => row.field === conflict)?.outcome, 'mismatch');
      assert.ok(result.observations.some(fact => fact.kind === 'conflict' && fact.field === conflict
        && fact.source === list && fact.timing === 'before_input'));
    }
  });
}

test('an uncertain close of the assigned session remains owed without a second close', async t => {
  await dispatch(t, { closeUncertain: true }, true);
});
