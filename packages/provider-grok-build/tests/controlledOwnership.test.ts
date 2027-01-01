// ------------------------------------------------------------------------------------------------
//                controlledOwnership.test.ts - Synthetic ACP peer, no CLI or account access
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, createControlReceipt } from '@agen-ai/provider-kit';

import { grokBuildControlSchema, parseGrokBuildControlReceipt } from '../src/controlReceipt.js';
import { grokBuildControlFields } from '../src/controlTypes.js';
import { createGrokBuildAcpBoundary } from '../src/node/acpBoundary.js';
import { closeGrokBuildAcpSession, initializeGrokBuildAcpSession } from '../src/node/acpLifecycle.js';
import { GROK_BUILD_ACP_LIMITS, GROK_BUILD_IDLE_NOTIFICATION_BYTES, GROK_BUILD_IDLE_NOTIFICATION_LIMIT,
  GROK_BUILD_PROCESS_START_TIMEOUT_MS } from '../src/node/constants.js';
import { reserveGrokBuild } from '../src/node/controls/runtime.js';
import { createGrokBuildAcpClient } from '../src/node/unknownMessages.js';
import {
  createScriptedGrokBuildProcess, grokBuildConfigOption, readGrokBuildFixture,
  type GrokBuildJson, type GrokBuildPeerMessage, type GrokBuildPeerScript,
} from '../src/testing/index.js';

const version = '3.7.22';
const cwd = '/fixture/approved-workspace';
const model = 'grok-fixture';
const launch = { version, build: '000000000000', platform: 'test', channel: 'stable',
  permissionModes: [], launchOptions: [], toolIds: [], denyRules: [], command: 'scripted', check() {} };
const agentInfo = { name: 'Grok', version };
const infoMethod = '_x.ai/session/info';
const authMethod = '_x.ai/auth/info';
const login = { methodId: 'cached_token', principalId: 'fixture-principal' };
const key = { methodId: 'xai.api_key' };
const capabilities = { sessionCapabilities: { close: {} } };

function fixture(t: TestContext, input: {
  readonly discovery?: boolean;
  readonly apiKey?: boolean;
  readonly initialize?: Record<string, GrokBuildJson>;
  readonly authenticate?: GrokBuildJson;
  readonly account?: () => GrokBuildJson;
  readonly replaceId?: boolean;
  readonly newClaims?: (id: string) => Record<string, GrokBuildJson>;
  readonly info?: Record<string, GrokBuildJson>;
  readonly infoEnvelope?: Record<string, GrokBuildJson>;
  readonly early?: NonNullable<GrokBuildPeerScript['onRequest']>;
  readonly trust?: boolean;
  readonly afterTrustAnswer?: () => void;
  readonly check?: () => void;
  readonly close?: GrokBuildJson;
  readonly invalidModel?: boolean;
} = {}) {
  const reservationId = randomUUID();
  const selection = { reservationId, model };
  const route = input.apiKey ? 'api-key' : 'harness-login';
  const observer = createControlReceipt(grokBuildControlSchema, {
    runtime: { version, route }, launchId: randomUUID(), proposalRevision: 'approved',
    selection: { ...selection, samplingModel: model },
  });
  const accounts: Readonly<Record<string, string>>[] = [];
  const { control, owed } = reserveGrokBuild({
    reservationId, workingDirectory: cwd, launch, route, check() { input.check?.(); },
    account(value) {
      assert.ok(Object.isFrozen(value));
      if (accounts[0] && !isDeepStrictEqual(value, accounts[0])) throw new ControlError('stale', 'send');
      accounts.push(value);
    },
    ...(!input.discovery && {
      menu: { version: 1, fields: grokBuildControlFields, permissionModes: [], launchOptions: [], toolIds: [], denyRules: [], exclusions: [],
        models: [{ id: model, label: model, efforts: [], inherited: { samplingModel: model } }] },
      execution: {
        selection, observer, sessionId: parseAgentSessionId('sdk-session'), expiresAtMs: Date.now() + 30_000,
        check() {}, reserveSend() { assert.fail('Unexpected prompt'); },
      },
    }),
  });
  const trust: string[] = [];
  const bindings: string[] = [];
  const boundary = createGrokBuildAcpBoundary({
    control, ...(input.trust && { openingTrust(request) {
      trust.push(request.requestingSessionId);
      request.enterAnswer({ outcome: 'trust' });
      input.afterTrustAnswer?.();
    } }),
  });
  const env: Record<string, string> = input.apiKey ? { XAI_API_KEY: 'synthetic-key' } : {};
  let requests: Parameters<NonNullable<GrokBuildPeerScript['onRequest']>>[2] | undefined;
  const peer = createScriptedGrokBuildProcess({
    initialize: native => ({ ...native, agentInfo, agentCapabilities: capabilities,
      _meta: { agentVersion: version, currentWorkingDirectory: cwd,
        defaultAuthMethodId: input.apiKey ? 'xai.api_key' : 'cached_token' },
      ...input.initialize }),
    async onRequest(message, notify, reverse): Promise<GrokBuildJson | undefined> {
      requests = reverse;
      switch (message.method) {
        case 'authenticate': return input.authenticate === undefined ? {} : input.authenticate;
        case authMethod: return input.account ? input.account() : input.apiKey ? key : login;
        case 'session/new':
          await input.early?.(message, notify, reverse);
          return { sessionId: input.replaceId ? randomUUID() : reservationId, ...input.newClaims?.(reservationId),
            configOptions: input.invalidModel ? [] : [grokBuildConfigOption('model', model)] };
        case infoMethod: return { ...input.infoEnvelope, result: { sessionId: reservationId, cwd, turnIndex: 0, model,
          context: { toolCallCount: 0, conversationItemCount: 8 }, ...input.info } };
        case '_x.ai/models/list': return { currentModelId: model, availableModels: [{ modelId: model, name: model }] };
        case 'session/close': return input.close === undefined ? {} : input.close;
      }
    },
  });
  const child = peer.processFactory({ command: launch.command, args: ['agent', '--no-leader', 'stdio'], cwd, env });
  const client = createGrokBuildAcpClient({ env }, {
    stdin: child.stdin, stdout: child.stdout, extensions: boundary.extensions,
    notificationHandlers: boundary.notificationHandlers, reverseRequestHandlers: boundary.reverseRequestHandlers,
    limits: GROK_BUILD_ACP_LIMITS, schemaProfile: 'v0.11.4', schemaChannel: 'unstable', outboundRequestIdPrefix: 'agenai-grok-',
  });
  t.after(async () => {
    await boundary.drain(1_000);
    await client.dispose();
    await child.terminate();
    assert.equal(peer.received.some(message => message.method === 'session/prompt'), false);
  });
  const open = (signal?: AbortSignal) => initializeGrokBuildAcpSession({
    client, control, boundary, env, providerThreadId: null, workspaceRoot: cwd, clientInfo: { name: 'test', version: '1' },
    authMode: input.apiKey ? 'api_key' : 'harness_login', requestTimeoutMs: 2_000, signal,
    onProviderThreadCreated: id => bindings.push(id),
  });
  const close = () => closeGrokBuildAcpSession(client, reservationId, { timeoutMs: 2_000 }, true);
  const calls = (method: string) => peer.received.filter(message => message.method === method);
  const reverse = (method: string, params: GrokBuildJson) => requests!(method, params);
  return { open, close, peer, calls, reverse, control, reservationId, bindings, trust, boundary, owed, observer, accounts };
}

for (const apiKey of [true, false]) {
  test(`explicit ${apiKey ? 'key' : 'cached login'} authenticates before reserving exactly one verified idle workspace`, async t => {
    const f = fixture(t, { apiKey });
    const session = await f.open();
    assert.equal(session.attestation.agentVersion, version);
    assert.equal(session.attestation.agentInfoVersion, version);
    assert.deepEqual(f.peer.received.map(message => message.method),
      ['initialize', 'authenticate', authMethod, 'session/new', infoMethod, '_x.ai/models/list']);
    assert.deepEqual(f.calls(authMethod)[0]?.params, {});
    assert.deepEqual(f.accounts, [apiKey ? key : login]);
    assert.deepEqual(f.calls('authenticate')[0]?.params, {
      methodId: apiKey ? 'xai.api_key' : 'cached_token', _meta: { headless: true },
    });
    assert.deepEqual(f.calls('session/new')[0]?.params, {
      cwd, mcpServers: [], _meta: { sessionId: f.reservationId, modelId: model },
    });
    assert.deepEqual(f.calls(infoMethod)[0]?.params, { sessionId: f.reservationId });
    assert.deepEqual(f.bindings, [f.reservationId]);
    assert.equal(f.control.canClose(), true);
    const receipt = parseGrokBuildControlReceipt(f.observer.receipt());
    assert.equal(receipt.ids.sessionId, f.reservationId);
    assert.equal(receipt.send, 'prepared');
    assert.equal(JSON.stringify(receipt).includes(cwd), false);
    assert.equal(JSON.stringify(receipt).includes(login.principalId), false);
    await f.control.pairs.verifyIdle();
    assert.equal(f.calls(authMethod).length, 2);
  });

  test(`terminal-only ${apiKey ? 'key' : 'cached login'} method refuses before authentication`, async t => {
    const f = fixture(t, { apiKey, initialize: {
      authMethods: [{ id: apiKey ? key.methodId : login.methodId, name: 'Terminal only', type: 'terminal', command: 'tool' }],
    } });
    await assert.rejects(f.open());
    assert.deepEqual(f.calls('authenticate'), []);
    assert.deepEqual(f.calls('session/new'), []);
  });
}

const deniedAccounts: [string, boolean, GrokBuildJson][] = [
  ['absent metadata', false, null], ['logged out', false, { methodId: null }],
  ['login with only a team', false, { methodId: login.methodId, teamId: 'team' }],
  ['login with an unusable email', false, { methodId: login.methodId, email: 'unavailable' }],
  ['cached to API key', false, key], ['API key to cached', true, login],
  ['browser method', false, { ...login, methodId: 'grok.com' }],
  ['nested result', false, { result: login }], ['competing result', true, { ...key, result: login }],
  ['invalid principal', false, { ...login, principalId: ' ' }],
  ['control character', false, { ...login, email: 'one\ntwo' }],
  ['malformed type', false, { ...login, principalType: {} }],
  ['oversize team', false, { ...login, teamId: 'x'.repeat(513) }],
  ['key with cached principal', true, { ...key, principalId: 'unexpected' }],
  ['key with team', true, { ...key, teamId: 'unexpected' }],
  ['key with email', true, { ...key, email: 'user@example.invalid' }],
];
for (const [name, apiKey, account] of deniedAccounts) {
  test(`unverified account blocks reservation — ${name}`, async t => {
    const f = fixture(t, { apiKey, account: () => account });
    await assert.rejects(f.open(), ControlError);
    assert.deepEqual(f.accounts, []);
    assert.deepEqual(f.calls('session/new'), []);
    assert.equal(f.owed(), false);
  });
}

for (const field of ['principalId', 'email', 'principalType', 'teamId', 'organizationId', 'methodId']) {
  test(`private account comparison checks ${field} again before input`, async t => {
    const identity = { ...login, email: 'private@example.invalid', principalType: 'agent',
      teamId: 'team-private', organizationId: 'org-private' };
    let account: GrokBuildJson = identity;
    const f = fixture(t, { account: () => account });
    await f.open();
    account = { ...identity, [field]: 'changed' };
    await assert.rejects(f.control.pairs.verifyIdle(), ControlError);
    assert.equal(f.calls(authMethod).length, 2);
    assert.deepEqual(f.accounts, [identity]);
    assert.doesNotMatch(JSON.stringify(f.observer.receipt()), /private|fixture-principal/u);
    assert.ok(f.control.canClose());
  });
}

test('cached funding appearing after key authentication blocks the Trial before input', async t => {
  let account: GrokBuildJson = { ...key, teamId: null };
  const f = fixture(t, { apiKey: true, account: () => account });
  await f.open();
  account = { ...key, teamId: 'other' };
  await assert.rejects(f.control.pairs.verifyIdle(), ControlError);
  assert.deepEqual(f.accounts, [key]);
  assert.equal(f.calls(authMethod).length, 2);
  assert.ok(f.control.canClose());
});

test('an email identifies a cached login when the optional principal and team fields are absent', async t => {
  const identity = { methodId: login.methodId, email: 'private@example.invalid' };
  const f = fixture(t, { account: () => ({ ...identity, principalId: null, teamId: null }) });
  await f.open();
  assert.deepEqual(f.accounts, [identity]);
});

test('an empty queue with startup reminders remains idle', async t => {
  const f = fixture(t, { info: { runningPromptId: null, heldPrompts: [] } });
  await f.open();
  assert.ok(f.control.canClose());
});

for (const limit of ['opening time', 'idle frames', 'idle bytes']) {
  test(`the ownership gate still bounds ${limit} after session/new`, async t => {
    const f = fixture(t);
    const sessionId = f.reservationId;
    if (limit === 'opening time') {
      f.boundary.bindSession(sessionId, 'new');
      f.boundary.acknowledgeNew!(); // Opening still needs the idle read and settings check.
      const late = performance.now() + GROK_BUILD_PROCESS_START_TIMEOUT_MS;
      t.mock.method(performance, 'now', () => late);
    } else await f.open();
    const method = '_x.ai/queue/changed';
    const padding = limit === 'idle bytes' ? 'x'.repeat(GROK_BUILD_IDLE_NOTIFICATION_BYTES / 2) : '';
    const notify = () => f.boundary.notificationHandlers[method]!({ method, params: { sessionId, entries: [], padding } });
    const allowed = limit === 'opening time' ? 0 : limit === 'idle bytes' ? 1 : GROK_BUILD_IDLE_NOTIFICATION_LIMIT;
    for (let i = 0; i < allowed; i++) await notify();
    f.control.check();
    await notify();
    assert.throws(f.control.check, ControlError);
  });
}

for (const [name, initialize] of [
  ['wrong protocol', { protocolVersion: 2 }],
  ['missing close', { agentCapabilities: {} }],
  ['missing versions', { agentInfo: null, _meta: {} }],
  ['conflicting info', { agentInfo: { ...agentInfo, version: '4.1.2' } }],
  ['conflicting metadata', { _meta: { agentVersion: '3.7.23' } }],
  ['foreign initialize workspace', { _meta: { agentVersion: version, currentWorkingDirectory: '/foreign' } }],
  ['malformed initialize workspace', { _meta: { agentVersion: version, currentWorkingDirectory: null } }],
  ['bare browser authentication', { authMethods: [{ id: 'grok.com', name: 'Grok' }] }],
  ['competing default', { _meta: { defaultAuthMethodId: 'xai.api_key' } }],
  ['duplicate route', { authMethods: [{ id: 'cached_token', name: 'one' }, { id: 'cached_token', name: 'two' }] }],
] satisfies [string, Record<string, GrokBuildJson>][]) {
  test(`${name} refuses before authentication or session creation`, async t => {
    const f = fixture(t, { initialize });
    await assert.rejects(f.open());
    assert.deepEqual(f.calls('authenticate'), []);
    assert.deepEqual(f.calls('session/new'), []);
    assert.equal(f.owed(), false);
  });
}

test('metadata alone attests a release, but a conflicting authentication acknowledgement blocks creation', async t => {
  const f = fixture(t, { initialize: { agentInfo: null }, authenticate: { methodId: 'xai.api_key' } });
  await assert.rejects(f.open());
  assert.equal(f.calls('authenticate').length, 1);
  assert.deepEqual(f.calls('session/new'), []);
});

for (const [name, info] of [
  ['identity', { sessionId: 'foreign' }], ['workspace', { cwd: cwd + '/..' }],
  ['nested identity', { _meta: { sessionId: 'foreign' } }],
  ['running prompt', { runningPromptId: 'prompt' }], ['busy metadata', { _meta: { 'x.ai/runningPromptId': 1 } }],
  ['busy session detail', { _meta: { 'x.ai/sessionDetail': { runningPromptId: 'active' } } }],
  ['held prompts', { heldPrompts: [{ id: 'prompt' }] }], ['malformed queue', { heldPrompts: {} }],
  ['index', { turnIndex: 1 }], ['missing tool evidence', { context: {} }], ['non-idle tool evidence', { context: { toolCallCount: 1 } }],
] satisfies [string, Record<string, GrokBuildJson>][]) {
  test(`session info with wrong ${name} leaves unresolved ownership and no public binding`, async t => {
    const f = fixture(t, { info });
    await assert.rejects(f.open());
    assert.deepEqual(f.bindings, []);
    assert.equal(f.calls(infoMethod).length, 1);
    assert.equal(f.control.canClose(), false);
    assert.equal(f.owed(), true);
    assert.deepEqual(parseGrokBuildControlReceipt(f.observer.receipt()).ids, {});
  });
}

for (const field of ['model', 'resolvedModelId']) {
  test(`ambiguous session info envelope cannot override nested ${field}`, async t => {
    const f = fixture(t, { infoEnvelope: { [field]: 'different' } });
    await assert.rejects(f.open());
    assert.equal(f.control.canClose(), false);
    assert.deepEqual(f.bindings, []);
    assert.deepEqual(f.calls('_x.ai/models/list'), []);
  });
}

test('a rewritten session ID is neither adopted nor used for another request', async t => {
  const f = fixture(t, { replaceId: true });
  await assert.rejects(f.open());
  assert.equal(f.owed(), true);
  assert.equal(f.control.canClose(), false);
  assert.deepEqual(f.calls(infoMethod), []);
  assert.deepEqual(f.calls('session/close'), []);
  assert.deepEqual(f.bindings, []);
  assert.deepEqual(parseGrokBuildControlReceipt(f.observer.receipt()).ids, {});
});

test('recorded workspace and session detail headers agree with the reserved session', async t => {
  const { sessionNew } = readGrokBuildFixture<{
    sessionNew: { _meta: { currentWorkingDirectory: string; 'x.ai/sessionDetail': Record<string, GrokBuildJson> } };
  }>('v1.0.88/initialize-and-session.json', cwd);
  const f = fixture(t, {
    newClaims: sessionId => ({ _meta: {
      currentWorkingDirectory: sessionNew._meta.currentWorkingDirectory,
      'x.ai/sessionDetail': { ...sessionNew._meta['x.ai/sessionDetail'], sessionId, currentModelId: model },
    } }),
    infoEnvelope: { _meta: { currentWorkingDirectory: cwd } },
    info: { _meta: { 'x.ai/sessionDetail': { cwd } } },
  });
  await f.open();
  assert.deepEqual(f.bindings, [f.reservationId]);
  assert.ok(f.control.canClose());
});

const contradictoryClaims: [string, Record<string, GrokBuildJson>][] = [
  ['workspace', { cwd: '/other' }],
  ['metadata workspace', { _meta: { currentWorkingDirectory: '/other' } }],
  ['malformed metadata', { _meta: [] }],
  ['malformed detail', { _meta: { 'x.ai/sessionDetail': null } }],
  ['detail identity', { _meta: { 'x.ai/sessionDetail': { sessionId: 'foreign', cwd } } }],
  ['detail workspace', { _meta: { 'x.ai/sessionDetail': { cwd: '/other' } } }],
  ['malformed identity', { _meta: { 'x.ai/sessionDetail': { sessionId: null } } }],
  ['header identity', { header: { sessionId: 'foreign' } }],
  ['nested metadata', { _meta: { 'x.ai/sessionDetail': { _meta: { currentWorkingDirectory: 1 } } } }],
];

for (const [name, claims] of contradictoryClaims) {
  for (const phase of ['session/new', 'session/info', 'info envelope']) {
    test(`conflicting ${phase} ${name} leaves only an unresolved reservation`, async t => {
      const f = fixture(t, phase === 'session/new' ? { newClaims: () => claims }
        : phase === 'session/info' ? { info: claims } : { infoEnvelope: claims });
      await assert.rejects(f.open());
      assert.equal(f.owed(), true);
      assert.equal(f.control.canClose(), false);
      assert.equal(f.calls(infoMethod).length, phase === 'session/new' ? 0 : 1);
      assert.deepEqual(f.calls('_x.ai/models/list'), []);
      assert.deepEqual(f.calls('session/close'), []);
      assert.deepEqual(f.bindings, []);
      assert.deepEqual(parseGrokBuildControlReceipt(f.observer.receipt()).ids, {});
    });
  }
}

test('a malformed catalog still allows cleanup of an independently verified session', async t => {
  const f = fixture(t, { invalidModel: true });
  await assert.rejects(f.open());
  assert.equal(f.control.canClose(), true);
  assert.deepEqual(f.bindings, []);
  assert.equal(parseGrokBuildControlReceipt(f.observer.receipt()).ids.sessionId, f.reservationId);
});

for (const [name, result, ok] of [
  ['standard', {}, true], ['closed', { _meta: { 'x.ai/closeOutcome': 'closed' } }, true],
  ['not resident', { _meta: { 'x.ai/closeOutcome': 'notResident' } }, true],
  ['unknown', { _meta: { 'x.ai/closeOutcome': 'other' } }, false],
  ['null', null, false], ['malformed', { _meta: [] }, false],
  ['foreign', { sessionId: 'unexpected' }, false], ['negative', { success: false }, false],
] satisfies [string, GrokBuildJson, boolean][]) {
  test(`strict close acknowledgement — ${name}`, async t => {
    const f = fixture(t, { close: result });
    await f.open();
    if (ok) await f.close();
    else await assert.rejects(f.close());
    assert.deepEqual(f.calls('session/close').map(message => message.params), [{ sessionId: f.reservationId }]);
  });
}

const trustMethod = '_x.ai/folder_trust/request';
test('a queued opening trust grant loses authority before the write and does not prevent owned cleanup', async t => {
  let revoked = false;
  let answer: GrokBuildPeerMessage | undefined;
  const f = fixture(t, {
    trust: true,
    check() { if (revoked) throw new ControlError('canceled', 'open'); },
    afterTrustAnswer() { queueMicrotask(() => { revoked = true; }); },
    async early(message, _notify, reverse) {
      const { sessionId } = (message.params as { _meta: { sessionId: string } })._meta;
      answer = await reverse(trustMethod, { sessionId, cwd, workspace: cwd, configKinds: ['hooks'] });
      return undefined;
    },
  });
  await assert.rejects(f.open());
  assert.deepEqual(f.trust, [f.reservationId]);
  assert.deepEqual(answer?.error, { code: -32800, message: 'Request cancelled' });
  assert.deepEqual(f.bindings, []);
  assert.equal(f.observer.receipt().invalidation?.code, 'canceled');
  assert.ok(f.control.canClose());
  await f.close();
  assert.equal(f.calls('session/close').length, 1);
});

for (const scenario of ['matching', 'foreign', 'wrong workspace', 'wrong cwd', 'discovery', 'no handler']) {
  test(`private opening trust — ${scenario}`, async t => {
    let answer: GrokBuildPeerMessage | undefined;
    const f = fixture(t, { discovery: scenario === 'discovery', trust: scenario !== 'no handler',
      async early(message, _notify, reverse) {
        const { sessionId } = (message.params as { _meta: { sessionId: string } })._meta;
        answer = await reverse(trustMethod, {
          sessionId: scenario === 'foreign' ? 'unrelated' : sessionId,
          cwd: scenario === 'wrong cwd' ? '/' : cwd, workspace: scenario === 'wrong workspace' ? '/' : cwd,
          configKinds: ['hooks'],
        });
        return undefined;
      },
    });
    if (scenario === 'matching') {
      await f.open();
      assert.deepEqual(f.trust, [f.reservationId]);
      assert.deepEqual(answer?.result, { outcome: 'trust' });
    } else {
      await assert.rejects(f.open());
      assert.deepEqual(f.bindings, []);
      assert.deepEqual(f.trust, []);
      assert.deepEqual(answer?.error, { code: -32800, message: 'Request cancelled' });
      assert.ok(f.control.canClose());
    }
  });
}

for (const scenario of ['foreign config', 'premature tool', 'replay', 'overflow', 'unverified child']) {
  test(`early session traffic is bounded and cannot mutate opening state — ${scenario}`, async t => {
    const f = fixture(t, { early(message, notify) {
      const { sessionId } = (message.params as { _meta: { sessionId: string } })._meta;
      const update = (value: GrokBuildJson) => notify('_x.ai/session_notification', { sessionId, update: value });
      switch (scenario) {
        case 'foreign config':
          notify('_x.ai/session_notification', { sessionId: 'foreign', update: { sessionUpdate: 'model_changed', model_id: 'foreign' } });
          break;
        case 'premature tool': update({ sessionUpdate: 'tool_call' }); break;
        case 'replay': update({ sessionUpdate: 'session_info_update', _meta: { isReplay: true } }); break;
        case 'overflow':
          for (let i = 0; i < 257; i++) update({ sessionUpdate: 'session_info_update' });
          break;
        case 'unverified child':
          update({ sessionUpdate: 'subagent_spawned', child_session_id: 'unknown', parent_session_id: sessionId });
          break;
      }
      return undefined;
    } });
    await assert.rejects(f.open());
    assert.ok(f.control.canClose());
    assert.deepEqual(f.bindings, []);
    assert.deepEqual(f.calls('_x.ai/models/list'), []);
  });
}

test('a canceled session/new cannot bind or adopt a late response', async t => {
  const controller = new AbortController();
  const f = fixture(t, { early() { controller.abort(); return undefined; } });
  await assert.rejects(f.open(controller.signal));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.bindings, []);
  assert.ok(f.owed());
  assert.equal(f.control.canClose(), false);
  assert.deepEqual(f.calls(infoMethod), []);
});

test('primary activity after the final idle check invalidates the write guard', async t => {
  const f = fixture(t);
  await f.open();
  await f.control.pairs.verifyIdle();
  const method = '_x.ai/session_notification';
  const params = { sessionId: f.reservationId, _meta: { 'x.ai/runningPromptId': 'other' }, update: { sessionUpdate: 'session_info_update' } };
  await f.boundary.notificationHandlers[method]!({ method, params });
  assert.throws(f.control.check, ControlError);
  assert.ok(f.control.canClose());
  await f.close();
});

test('only a verified subagent can route its request through the active primary turn', async t => {
  const f = fixture(t);
  await f.open();
  const asked: string[] = [];
  const events: string[] = [];
  f.control.dispatched();
  f.boundary.bindTurnRoute({ turnId: 'fixture-turn', acceptsRequests: true, onNotification(event) { events.push(event.method); },
    onRequest(request) { asked.push(request.requestingSessionId); request.cancel(); },
  });
  const child = randomUUID();
  const method = '_x.ai/session_notification';
  await f.boundary.notificationHandlers[method]!({ method, params: {
    sessionId: f.reservationId, update: { sessionUpdate: 'subagent_spawned', child_session_id: child, parent_session_id: f.reservationId },
  } });
  const question = (sessionId: string) => f.reverse('_x.ai/ask_user_question', { sessionId, questions: [] });
  assert.deepEqual((await question(child)).result, { outcome: 'cancelled' });
  assert.deepEqual((await question('unverified')).result, { outcome: 'cancelled' });
  assert.deepEqual(asked, [child]);
  assert.throws(() => f.control.check());
  const complete = '_x.ai/session/prompt_complete';
  for (const sessionId of ['unverified', f.reservationId]) {
    await f.boundary.notificationHandlers[complete]!({ method: complete, params: { sessionId } });
  }
  assert.deepEqual(events, [method, complete]);
});
