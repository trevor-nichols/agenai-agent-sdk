// ------------------------------------------------------------------------------------------------
//                controlledLifecycle.test.ts - Cleanup obligations across public Grok Build ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { GROK_BUILD_PROVIDER_KEY, parseGrokBuildControlReceipt } from '../src/index.js';
import { GROK_BUILD_PROCESS_START_TIMEOUT_MS } from '../src/node/constants.js';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '../src/node/index.js';
import { createScriptedGrokBuildProcess, grokBuildConfigOption, type GrokBuildJson } from '../src/testing/index.js';

type Fault = 'mode' | 'late-mode' | 'selection' | 'late-selection' | 'late-ownership' | 'unverified' | 'probe-activity' | 'dispose'
  | 'detail-id' | 'detail-model' | 'busy-opening' | 'late-principal' | 'principal' | 'rewrite' | 'close' | 'probe-close' | 'workspace' | 'model' | 'changed' | 'none';
type Claims = Record<string, GrokBuildJson>;
type SessionClaims = {
  created?: Claims; opening?: Claims; idle?: Claims; nested?: Claims; idleResult?: Claims; inherited?: boolean;
  probe?: { beforeNewReply?: Claims[]; created?: Claims; idle?: Claims; beforeWrite?: Claims; duringWrite?: Claims; response?: Claims;
    effort?: boolean; onWrite?: number; writes: number };
  queue?: Claims;
  waitAfterOpenMs?: number;
  disposeOnInfo?: boolean;
  notification?: Claims | ((sessionId: string, cwd: string) => Claims);
};
async function fixture(t: TestContext, fault: Fault, claims?: SessionClaims) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-reservation-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homePath = join(root, 'state');
  const workingDirectory = join(root, 'trial');
  mkdirSync(homePath);
  mkdirSync(workingDirectory);
  const binaryPath = join(root, 'grok');
  writeFileSync(binaryPath, `#!/bin/sh
case "$*" in
  --version) echo 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]' ;;
  --help) echo '  --permission-mode <MODE>
       Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]' ;;
  'agent --help') echo '   --no-leader' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const model = 'grok-test';
  const reservationId = randomUUID();
  const probe = claims?.probe;
  const configOptions = [grokBuildConfigOption('model', model)];
  const modelRow: Claims = { modelId: model, name: model };
  if (probe?.effort) {
    configOptions.push(grokBuildConfigOption('reasoning_effort', 'effort-low'));
    modelRow._meta = { supportsReasoningEffort: true, reasoningEffort: 'low',
      reasoningEfforts: [{ id: 'effort-low', value: 'low', default: true }] };
  }
  let probeId: string | undefined;
  let probeReads = 0;
  let probeWrites = 0;
  let drift = false;
  let disposal: Promise<unknown> | undefined;
  const closed: string[] = [];
  const peer = createScriptedGrokBuildProcess({
    initialize: {
      protocolVersion: 1, _meta: { agentVersion: '2.0.31' }, authMethods: [{ id: 'cached_token', name: 'Login' }],
      agentCapabilities: { sessionCapabilities: { close: {} } },
    },
    onRequest({ method, params }, notify): GrokBuildJson | undefined {
      const input = params as { _meta: { sessionId: string }; sessionId: string };
      const trial = input.sessionId === reservationId;
      switch (method) {
        case 'authenticate': return {};
        case '_x.ai/auth/info':
          if (drift && claims?.queue) {
            notify('_x.ai/queue/changed', { sessionId: reservationId, ...claims.queue });
          } else if (drift && claims?.notification) {
            const { notification } = claims;
            notify('session/update', { sessionId: reservationId,
              ...(typeof notification === 'function' ? notification(reservationId, workingDirectory) : notification) });
          } else if (drift && fault === 'late-mode' && !claims) {
            notify('session/update', { sessionId: reservationId, update: {
              sessionUpdate: 'config_option_update',
              configOptions: [...configOptions, grokBuildConfigOption('permissionMode', 'bypassPermissions')],
            } });
          }
          return { methodId: 'cached_token', principalId: (drift && fault === 'late-principal') || (fault === 'principal' && closed.length) ? 'changed' : 'test' };
        case 'session/new': {
          const id = input._meta.sessionId;
          if (id !== reservationId) {
            probeId = id;
            for (const detail of probe?.beforeNewReply ?? []) {
              notify('session/update', { sessionId: id, update: {
                sessionUpdate: 'session_info_update', _meta: { 'x.ai/sessionDetail': detail },
              } });
            }
          }
          return {
            sessionId: id === reservationId && fault === 'rewrite' ? randomUUID() : id,
            configOptions: id === reservationId && fault === 'mode' && !claims
              ? [...configOptions, grokBuildConfigOption('permission_mode', 'bypassPermissions')] : configOptions,
            _meta: { currentWorkingDirectory: workingDirectory, 'x.ai/sessionDetail': {
              sessionId: id === reservationId && fault === 'detail-id' ? randomUUID() : id,
              cwd: workingDirectory, currentModelId: id === reservationId && fault === 'detail-model' ? 'other' : model,
            } },
            ...(id === reservationId ? claims?.created : probe?.created),
          };
        }
        case '_x.ai/session/info': {
          if (trial && claims?.disposeOnInfo) disposal = Promise.resolve(instance.dispose());
          const info = { sessionId: input.sessionId, context: { toolCallCount: 0 }, turnIndex: 0,
            cwd: trial && fault === 'workspace' ? root : workingDirectory, model: trial && fault === 'model' ? 'other' : model };
          if (!trial && probe) return { ...info, ...(probeReads++ > 0 && probe.idle ? probe.idle : { turns: 3 }) };
          if (!trial || !claims) return info;
          const result = { ...info, ...claims.nested, ...(drift && claims.idleResult) };
          return { ...(drift ? claims.idle : claims.opening), result };
        }
        case '_x.ai/models/list':
          if (probeId && !closed.length && probe?.beforeWrite) notify('session/update', { sessionId: probeId, ...probe.beforeWrite });
          return { currentModelId: model, availableModels: [modelRow] };
        case 'session/set_config_option':
          if (probe?.onWrite && ++probeWrites !== probe.onWrite) return { configOptions };
          if (probe?.duringWrite) notify('session/update', { sessionId: input.sessionId, ...probe.duringWrite });
          return { configOptions, ...probe?.response };
        case 'session/close':
          closed.push(input.sessionId);
          return fault === (trial ? 'close' : 'probe-close') ? { _meta: { 'x.ai/closeOutcome': 'unknown' } } : {};
        default: return undefined;
      }
    },
  });
  const instanceId = parseAgentInstanceId('grok-controlled');
  const sessionId = parseAgentSessionId('trial-session');
  let approval: ReturnType<GrokBuildControlledProviderOptions['readApproval']> = null;
  const provider = createGrokBuildControlledProvider({
    version: 1, env: { HOME: root }, binaryPath, homePath, clientInfo: { name: 'test', version: '1' },
    credentials: 'harness-login', readAuthority: () => 'account-one', readApproval: () => approval,
    processFactory: peer.processFactory,
  });
  const instance = await provider.driver.materialize({ instanceId, providerKey: GROK_BUILD_PROVIDER_KEY, driverConfiguration: {} });
  const discovery = await provider.discover({ instanceId, workingDirectory });
  if (probe) assert.equal(peer.received.filter(frame => frame.method === 'session/set_config_option').length, probe.writes);
  if (fault === 'probe-activity') {
    assert.equal(discovery.kind, 'unavailable');
    assert.equal(await instance.dispose(), undefined);
    assert.deepEqual(closed, [probeId]);
    assert.equal(peer.terminations.length, 1);
    assert.equal(peer.received.some(frame => frame.method === 'session/prompt'), false);
    return;
  }
  if (fault === 'probe-close') {
    assert.equal(discovery.kind, 'unavailable');
    await assert.rejects(async () => instance.dispose());
    assert.equal(closed.length, 1);
    assert.equal(peer.terminations.length, 1);
    return;
  }
  assert.equal(discovery.kind, 'available', JSON.stringify(discovery));
  assert.equal(closed.length, 1);
  const prepared = provider.prepare({
    discovery, sessionId, selection: { reservationId, model, ...(!claims?.inherited && { permissionMode: 'default' as const }) },
    expiresAtMs: Date.now() + 30_000 + (claims?.waitAfterOpenMs ?? 0),
  });
  assert.equal(prepared.kind, 'ready');
  const { launch } = prepared;
  approval = launch.approval;
  if (fault === 'changed') writeFileSync(join(homePath, 'config.toml'), '# changed\n');
  let bindings = 0;
  const opening = async () => instance.adapter.createSession({
    workingDirectory, sessionId, configuration: launch.sessionConfiguration, onBindingCreated() { bindings++; },
  });
  const unresolved = fault === 'detail-id' || fault === 'rewrite' || fault === 'workspace' || fault === 'unverified';
  const allowed = fault === 'none' && !!claims;
  const late = fault === 'late-mode' || fault === 'late-selection' || fault === 'late-principal' || fault === 'late-ownership';
  if (fault === 'close' || fault === 'none' || late) {
    const session = await opening();
    assert.equal(bindings, 1);
    assert.equal(session.environment.kind, 'unsupported');
    if (allowed || late) {
      const delay = claims?.waitAfterOpenMs;
      if (delay) {
        const now = performance.now.bind(performance);
        t.mock.method(performance, 'now', () => now() + delay);
      }
      drift = true;
      const turn = session.startTurn({
        parts: [{ type: 'text', text: 'Withheld' }], turnId: parseAgentTurnId('controlled'), interactionMode: launch.interactionMode,
      });
      for await (const output of turn.outputs) {
        if (output.kind === 'event' && output.event.type === 'turn.completed') {
          assert.equal(output.event.payload.outcome === 'completed', allowed);
        }
      }
      assert.equal(launch.receipt().send, allowed ? 'settled' : 'refused');
    }
    const results = await Promise.allSettled([session.close({ reason: 'shutdown' }), instance.dispose()]);
    if (fault === 'close') {
      assert.equal(results.some(result => result.status === 'rejected'), true);
      await assert.rejects(async () => instance.dispose());
    } else assert.deepEqual(results.map(result => result.status), ['fulfilled', 'fulfilled']);
  } else {
    await assert.rejects(opening);
    assert.equal(bindings, 0);
    if (claims?.disposeOnInfo) {
      assert.ok(disposal);
      // The concurrent attempt may still owe the opening itself. Once it has
      // unwound, the retries below must only owe an unverified reservation.
      await disposal;
      assert.equal(closed.includes(reservationId), !unresolved);
      assert.equal(launch.receipt().send, 'refused');
      assert.equal(launch.receipt().refusal?.code, 'canceled');
      assert.equal(launch.receipt().ids.sessionId, unresolved ? undefined : reservationId);
    }
    assert.equal(Boolean(await instance.dispose()), unresolved);
    assert.equal(Boolean(await instance.dispose()), unresolved);
  }
  const receipt = parseGrokBuildControlReceipt(JSON.parse(JSON.stringify(launch.receipt())));
  assert.equal(receipt.cleanup, unresolved || fault === 'close' ? 'owed' : 'confirmed');
  if (fault === 'mode' || fault === 'late-mode') assert.equal(receipt.invalidation?.field, 'permissionMode');
  if (fault === 'late-ownership') {
    if (claims?.idleResult) assert.equal(receipt.refusal?.code, 'mismatch');
    else assert.equal(receipt.invalidation?.code, 'mismatch');
  }
  if (fault === 'selection' || fault === 'late-selection') {
    assert.equal(receipt.invalidation?.field, 'model');
    assert.equal(receipt.fields.find(field => field.field === 'model')?.outcome, 'mismatch');
  }
  if (allowed) {
    assert.equal(receipt.invalidation, undefined);
    assert.equal(receipt.fields.find(field => field.field === 'permissionMode')?.outcome, 'unavailable');
  }
  const unopened = fault === 'changed' || fault === 'principal';
  assert.equal(closed.length, unresolved || unopened ? 1 : 2);
  if (!unresolved && !unopened) assert.equal(closed[1], reservationId);
  assert.equal(peer.terminations.length, fault === 'changed' ? 1 : 2);
  assert.equal(peer.received.filter(frame => frame.method === 'session/prompt').length, allowed ? 1 : 0);
}

for (const fault of ['none', 'mode', 'late-mode', 'detail-id', 'detail-model', 'late-principal', 'principal', 'close', 'probe-close', 'rewrite', 'workspace', 'model', 'changed'] as const) {
  test(`Grok Build cleanup closes only verified reservations once and retains unresolved debt — ${fault}`, t => fixture(t, fault));
}

test('disposal during the first idle read closes a verified reservation without reopening consent', t =>
  fixture(t, 'dispose', { disposeOnInfo: true }));
test('disposal during the first idle read leaves an unverified reservation owed', t =>
  fixture(t, 'workspace', { disposeOnInfo: true }));

const match = { permissionMode: 'default' };
const conflict = { permission_mode: 'bypassPermissions' };
const detail = { 'x.ai/sessionDetail': conflict };
const contrary = { _meta: detail };

for (const [name, input] of [
  ['session/new detail', { created: { ...match, ...detail } }],
  ['session/new metadata', { created: { ...match, ...contrary } }],
  ['session/info envelope only', { opening: conflict }],
  ['session/info envelope against result', { opening: contrary, nested: match }],
  ['session/info result against envelope', { opening: match, nested: detail }],
  ['session/info nested metadata', { opening: match, nested: contrary }],
] satisfies [string, SessionClaims][]) {
  test(`wrong opening permission in ${name} preserves verified cleanup without binding`, t => fixture(t, 'mode', input));
}

for (const [name, input] of [
  ['idle envelope only', { idle: conflict }],
  ['idle metadata against matching result', { idle: contrary, nested: match }],
  ['idle result metadata against matching envelope', { idle: match, idleResult: contrary }],
  ['idle config options', { idle: { configOptions: [grokBuildConfigOption('permissionMode', 'auto')] } }],
  ['notification envelope', { notification: { ...contrary, update: { sessionUpdate: 'session_info_update', ...match } } }],
  ['notification detail', { notification: { ...match, update: { sessionUpdate: 'session_info_update', ...detail } } }],
] satisfies [string, SessionClaims][]) {
  test(`wrong permission in ${name} blocks the prompt and preserves verified cleanup`, t => fixture(t, 'late-mode', input));
}

test('matching permission claims permit one prompt without upgrading launch evidence', t => fixture(t, 'none', {
  created: { 'x.ai/sessionDetail': match }, opening: { _meta: { 'x.ai/sessionDetail': match } },
  idle: { permission_mode: 'default' }, nested: { ...match, commands: [conflict] },
}));

test('omitting permission mode preserves the native setting', t => fixture(t, 'none', {
  inherited: true, created: detail, opening: conflict, idle: contrary, nested: conflict,
}));

const selectedModel = { modelId: 'grok-test' };
const wrongModel = { _meta: { 'x.ai/sessionDetail': { currentModelId: 'other' } } };

test('a conflicting opening envelope prevents binding and retains independent cleanup ownership', t => fixture(t, 'selection', {
  opening: wrongModel, nested: selectedModel,
}));

test('a conflicting final idle option prevents the prompt and still closes the reservation', t => fixture(t, 'late-selection', {
  idle: selectedModel, idleResult: { configOptions: [grokBuildConfigOption('model', 'other')] },
}));

test('a conflicting notification header prevents the prompt and still closes the reservation', t => fixture(t, 'late-selection', {
  notification: { ...wrongModel, update: { sessionUpdate: 'session_info_update', ...selectedModel } },
}));

test('matching selection headers permit one prompt despite unrelated catalog rows and mode values', t => fixture(t, 'none', {
  opening: selectedModel, nested: { mode: 'plan', models: { availableModels: [{ modelId: 'other' }] } },
  notification: { update: { sessionUpdate: 'session_info_update', ...selectedModel } },
  idle: { header: { currentModelId: 'grok-test' } },
}));

const waitAfterOpenMs = GROK_BUILD_PROCESS_START_TIMEOUT_MS + 1_000;
test('a minimal session update after the startup timeout still permits the approved prompt', t => fixture(t, 'none', {
  waitAfterOpenMs, notification: { update: { sessionUpdate: 'session_info_update' } },
}));

test('an empty native queue after the startup timeout leaves the reservation idle', t => fixture(t, 'none', {
  waitAfterOpenMs, queue: { entries: [], runningPromptId: null, runningKind: null, runningText: null, runningCombinedTexts: null },
}));

test('a queued prompt prevents first input even when both idle reads agree', t => fixture(t, 'late-ownership', {
  waitAfterOpenMs, queue: { entries: [{ id: 'waiting', text: 'Queued input' }] },
}));

test('a running prompt in a queue broadcast prevents first input', t => fixture(t, 'late-ownership', {
  queue: { entries: [], runningPromptId: 'already-running' },
}));

const runningQueue: [string, Claims][] = [
  ['kind without ID', { runningKind: 'prompt' }],
  ['kind with null ID', { runningKind: 'bash', runningPromptId: null }],
  ['display text', { runningText: 'Active input' }],
  ['merged inputs', { runningCombinedTexts: ['first', 'second'] }],
];
for (const [name, running] of runningQueue) {
  test(`a partial queue broadcast disproves idleness by ${name}`, t => fixture(t, 'late-ownership', {
    queue: { entries: [], ...running },
  }));
}

test('a busy session/new prevents binding even when the independent idle read permits cleanup', t => fixture(t, 'busy-opening', {
  created: { _meta: { 'x.ai/sessionDetail': { 'x.ai/runningPromptId': 'other' } } },
}));

const turnDetail = (turns: GrokBuildJson) => ({ _meta: { 'x.ai/sessionDetail': { turns } } });
const countUpdate = (turns: GrokBuildJson) => ({ update: { sessionUpdate: 'session_info_update', ...turnDetail(turns) } });

for (const [source, probe] of [
  ['session/new', { created: turnDetail(2), writes: 0 }],
  ['update before the first setting', { beforeWrite: countUpdate(4), writes: 0 }],
  ['update during a setting followed by the original count', { duringWrite: countUpdate(4), response: turnDetail(3), writes: 1 }],
  ['setting reply', { response: turnDetail(4), writes: 1 }],
  ['idle read after a setting', { idle: { turns: 4 }, writes: 1 }],
  ['missing count on a complete idle read', { idle: {}, writes: 1 }],
] satisfies [string, NonNullable<SessionClaims['probe']>][]) {
  test(`discovery stops writes and closes the probe on count drift in ${source}`,
    t => fixture(t, 'probe-activity', { probe }));
}

const probeConflicts: Claims[] = [
  { sessionId: 'foreign' }, { cwd: '/different' }, { turnIndex: 1 }, { runningPromptId: 'running' }, { context: { toolCallCount: 1 } },
];
for (const claim of probeConflicts) {
  test(`a conflicting ${Object.keys(claim)[0]} in a setting reply ends discovery and closes only the probe`,
    t => fixture(t, 'probe-activity', { probe: { response: { _meta: { 'x.ai/sessionConfig': claim } }, writes: 1 } }));
}

test('discovery accepts stable startup reminders across setting changes and sparse notifications', t => fixture(t, 'none', {
  probe: { created: turnDetail(3), idle: { turns: 3 }, beforeWrite: countUpdate(3),
    duringWrite: { update: { sessionUpdate: 'session_info_update' } },
    response: { ...turnDetail(3), commands: [{ cwd: '/elsewhere', turns: 4 }] }, writes: 2 },
}));

test('a nonzero startup turn count can agree across full reads, headers and notifications', t => fixture(t, 'none', {
  created: turnDetail(3), nested: { turns: 3 }, opening: turnDetail(3), notification: countUpdate(3),
}));

test('an earlier session detail with a different turn count prevents binding but preserves cleanup', t => fixture(t, 'busy-opening', {
  created: turnDetail(2), nested: { turns: 3 },
}));

test('a late notification cannot override a stable turn count in both complete reads', t => fixture(t, 'late-ownership', {
  nested: { turns: 3 }, notification: countUpdate(4),
}));

test('a single sparse turn count can accompany two full reads without counts', t => fixture(t, 'none', {
  notification: countUpdate(3),
}));

test('contradictory sparse turn counts block the prompt even when both complete reads omit counts', t => fixture(t, 'late-ownership', {
  created: turnDetail(3), notification: countUpdate(2),
}));

for (const turns of [null, '3', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
  test(`invalid sparse turn count blocks the prompt without another count — ${JSON.stringify(turns)}`,
    t => fixture(t, 'late-ownership', { notification: countUpdate(turns) }));
}

test('explicitly idle session details allow the approved prompt', t => fixture(t, 'none', {
  notification: { _meta: { 'x.ai/runningPromptId': null }, update: {
    sessionUpdate: 'session_info_update', runningPromptId: null, heldPrompts: [], turnIndex: 0, context: { toolCallCount: 0 },
  } },
}));

const activity: [string, Claims][] = [
  ['active prompt', { runningPromptId: 'running' }],
  ['queued prompt', { heldPrompts: [{ id: 'queued' }] }],
  ['advanced turn', { turnIndex: 1 }],
  ['tool execution', { context: { toolCallCount: 1 } }],
];
for (const [name, claim] of activity) {
  test(`pre-dispatch activity blocks input and retains cleanup — ${name}`, t => fixture(t, 'late-ownership', {
    notification: { update: { sessionUpdate: 'session_info_update', ...claim } },
  }));
}

test('late ownership checks accept matching headers and ignore unrelated command and catalog details', t => fixture(t, 'none', {
  notification(sessionId, cwd) {
    const other = { sessionId: randomUUID(), cwd: '/other' };
    return {
      _meta: { 'x.ai/sessionDetail': { sessionId, cwd } },
      update: { sessionUpdate: 'session_info_update', _meta: { 'x.ai/sessionDetail': { sessionId, cwd } },
        commands: [other], models: { availableModels: [{ modelId: 'other', _meta: other }] } },
    };
  },
}));

const ownershipConflicts: [string, Claims][] = [['session ID', { sessionId: randomUUID() }], ['workspace', { cwd: '/other' }]];
const legacy = (claims: Claims) => ({ _meta: { 'x.ai/sessionConfig': {
  options: [{ id: 'grok-test', category: 'model', selected: true }], ...claims,
} } });

const otherModel = legacy({ options: [{ id: 'other', category: 'model', selected: true }] });
const earlySelection = { currentModelId: 'grok-test', reasoningEffort: 'low', reasoning_effort: 'effort-low' };
test('matching model, effort value and option ID before session/new reply permit discovery', t => fixture(t, 'none', {
  probe: { effort: true, beforeNewReply: [earlySelection], writes: 5 },
}));

for (const [field, value, corrected] of [
  ['currentModelId', 'other', false], ['currentModelId', 'other', true], ['reasoningEffort', 'high', false],
  ['reasoningEffort', 'effort-low', false], ['reasoning_effort', 'effort-high', true],
] as const) {
  const beforeNewReply = [{ [field]: value }, ...(corrected ? [earlySelection] : [])];
  test(`a conflicting ${field}=${value} before session/new reply stops discovery${corrected ? ' even after a correction' : ''}`, t =>
    fixture(t, 'probe-activity', { probe: { effort: true, beforeNewReply, writes: 0 } }));
}

const lowOption = grokBuildConfigOption('reasoning_effort', 'effort-low');
const active = [grokBuildConfigOption('model', 'grok-test'), lowOption];
for (const [name, probe] of [
  ['legacy model', { response: otherModel, writes: 1 }],
  ['legacy effort ID', { response: legacy({ options: [{ id: 'effort-high', category: 'mode', selected: true }] }), writes: 1 }],
  ['effort value', { response: { reasoningEffort: 'high' }, onWrite: 3, writes: 3 }],
  ['model before rollback of effort', { response: { models: { currentModelId: 'other' } }, onWrite: 4, writes: 4 }],
  ['final rollback', { response: { header: { reasoning_effort: 'high' } }, onWrite: 5, writes: 5 }],
  ['in-flight update envelope', { duringWrite: { ...otherModel, update: { sessionUpdate: 'session_info_update' } }, writes: 1 }],
  ['in-flight option update', { duringWrite: { update: { sessionUpdate: 'config_option_update', configOptions: active,
    ...otherModel } }, writes: 1 }],
  ['in-flight effort value', { duringWrite: { update: { sessionUpdate: 'session_info_update', reasoningEffort: 'high' } }, writes: 1 }],
] satisfies [string, NonNullable<SessionClaims['probe']>][]) {
  test(`discovery stops on a conflicting ${name} despite a matching option list`, t =>
    fixture(t, 'probe-activity', { probe: { effort: true, ...probe } }));
}

test('matching native effort values, selected IDs and sparse updates qualify the probe', t => fixture(t, 'none', {
  probe: { effort: true, writes: 5, duringWrite: { update: { sessionUpdate: 'config_option_update', configOptions: active,
    reasoning_effort: 'effort-low' } }, response: { ...legacy({ options: [
      { id: 'effort-low', category: 'mode', selected: true }, { id: 'grok-test', category: 'model', selected: true },
    ] }), reasoningEffort: 'low' } },
}));

test('legacy sessionConfig with a foreign reservation prevents binding and close', t => fixture(t, 'unverified', {
  created: legacy({ sessionId: randomUUID() }),
}));

test('legacy sessionConfig with a foreign workspace in the initial idle read prevents binding and close', t => fixture(t, 'unverified', {
  opening: legacy({ cwd: '/other' }),
}));

test('legacy sessionConfig activity prevents binding but allows independently verified cleanup', t => fixture(t, 'busy-opening', {
  created: legacy({ turnIndex: 1 }),
}));

for (const [name, claim] of [...ownershipConflicts, ...activity]) {
  test(`legacy sessionConfig blocks input at the final idle read — ${name}`, t => fixture(t, 'late-ownership', {
    idleResult: legacy(claim),
  }));
  test(`legacy sessionConfig blocks input in a primary session update — ${name}`, t => fixture(t, 'late-ownership', {
    notification: { update: { sessionUpdate: 'session_info_update', ...legacy(claim) } },
  }));
}

test('legacy sessionConfig checks sparse turn counts before dispatch', t => fixture(t, 'late-ownership', {
  nested: { turns: 2 }, notification: { update: { sessionUpdate: 'session_info_update', ...legacy({ turns: 3 }) } },
}));

test('matching legacy sessionConfig permits settings and leaves option metadata opaque', t => fixture(t, 'none', {
  created: legacy({ permissionMode: 'default', turnIndex: 0 }),
  notification: (sessionId, cwd) => ({ update: { sessionUpdate: 'session_info_update', ...legacy({
    sessionId, cwd, runningPromptId: null, options: [{ category: 'model', id: 'grok-test', selected: true,
      _meta: { sessionId: 'foreign', cwd: '/other', turnIndex: 1 } }],
  }) } }),
}));

for (const [field, claim] of ownershipConflicts) {
  const header = { _meta: { 'x.ai/sessionDetail': claim } };
  for (const location of ['envelope', 'event'] as const) {
    test(`late ownership conflict in the ${location} ${field} blocks input and closes the verified session`, t => fixture(t, 'late-ownership', {
      notification: {
        ...(location === 'envelope' && header),
        update: { sessionUpdate: 'session_info_update', ...(location === 'event' && header) },
      },
    }));
  }
}
