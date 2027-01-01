// ------------------------------------------------------------------------------------------------
//                controlledWorkspace.test.ts - Pin writable Codex openings to the native process directory
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentApprovalOptionId } from '@agen-ai/agent-protocol';
import { validateAgentProviderAdapter } from '@agen-ai/agent-runtime';

import { parseCodexControlReceipt } from '../src/index.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { createCodexTurnSelection } from '../src/node/turn/selection.js';
import { controls, model, pair, settings } from './support/controlledPeer.js';
import { readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { controlledObservation, observationThread, report } from './support/selectionTurn.js';
import { submit, task } from './support/verifiedSession.js';

const selection = {
  ...pair, access: { kind: 'sandbox', mode: 'workspace-write' }, approvalPolicy: 'on-request', approvalsReviewer: 'user',
} as const;
const workspace = {
  type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false,
};
const keyFlags = { cli_auth_credentials_store: 'ephemeral', openai_base_url: 'https://api.openai.com/v1' };

interface Sources {
  trust?: 'none' | 'unrelated' | 'exact' | 'untrusted';
  project?: 'enabled' | 'disabled' | 'unknown' | 'self-trust' | 'unknown trust';
  revision?: string;
  values?: CodexJsonObject;
}

// Synthetic private TOML source and resolved config/read. The native effective view carries null
// for unset model_provider and sandbox_mode. No user file, project trust or login is written.
function sourceRead(key: boolean, home: string, cwd: string, sources: Sources) {
  const user = {
    cli_auth_credentials_store: key ? 'ephemeral' : 'file', mcp_oauth_credentials_store: 'file',
    history: { persistence: 'none' }, features: { memories: false }, skills: { bundled: { enabled: false } },
    ...(sources.trust && sources.trust !== 'none' && {
      projects: {
        [sources.trust === 'unrelated' ? '/other-workspace' : cwd]: {
          trust_level: sources.trust === 'untrusted' ? 'untrusted' : 'trusted',
        },
      },
    }),
    ...sources.values,
  };
  const origin = {
    name: { type: 'user', file: join(home, 'config.toml'), profile: null },
    version: 'sha256:' + (sources.revision ?? 'a').repeat(64),
  };
  const flags = { name: { type: 'sessionFlags' }, version: 'sha256:' + 'b'.repeat(64) };
  const selfTrust = sources.project === 'self-trust' || sources.project === 'unknown trust';
  const project = {
    name: { type: sources.project?.startsWith('unknown') ? 'futureLayer' : 'project', dotCodexFolder: join(cwd, '.codex') },
    version: 'sha256:' + 'c'.repeat(64),
    config: { ...(selfTrust && { projects: { [cwd]: { trust_level: 'trusted' } } }) },
    ...(sources.project === 'disabled' && { disabledReason: 'Untrusted workspace' }),
  };
  return { result: {
    config: {
      model_provider: null, model_providers: {}, chatgpt_base_url: 'https://chatgpt.com/backend-api/', openai_base_url: null,
      approval_policy: null, approvals_reviewer: null, sandbox_mode: null, model: null, model_reasoning_effort: null,
      ...user, ...project.config, ...(key && keyFlags),
    },
    layers: [
      ...(key ? [{ ...flags, config: keyFlags }] : []), ...(sources.project ? [project] : []), { ...origin, config: user },
    ],
    origins: Object.fromEntries([
      ...Object.keys(user).map((name) => [name, origin]),
      ...(key ? Object.keys(keyFlags).map((name) => [name, flags]) : []),
    ]),
  } };
}

async function fixture(t: TestContext, key: boolean, sources: Sources = {}, requirements: CodexJsonObject | null = null,
  opening: CodexJsonObject = {}) {
  return controls(t, {
    key,
    reads: {
      'config/read': ({ params, codexHome }) => sourceRead(key, codexHome!, String(params.cwd), sources),
      'configRequirements/read': () => ({ result: { requirements } }),
    },
    opening: { reasoningEffort: null, sandbox: workspace, activePermissionProfile: null, serviceTier: null, ...opening },
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, { sandboxPolicy: workspace })] }),
  });
}

function assertNoTrustWrites({ peer }: Awaited<ReturnType<typeof fixture>>, threadId?: string) {
  // With a null opening effort, close restores the catalog default. Nothing else may change.
  assert.deepEqual(peer.writes('thread/settings/update').map(request => request.params),
    threadId ? [{ threadId, effort: model.defaultReasoningEffort }] : []);
  for (const method of ['config/value/write', 'config/batchWrite']) {
    assert.equal(peer.writes(method).length, 0, method);
  }
}

const spawn = { subAgent: { thread_spawn: { parent_thread_id: 'private-parent', depth: 1 } } };

const conflictingThreads: readonly [string, CodexJsonObject][] = [
  ['different model', { model: 'other-model' }],
  ['prior history', { turns: [{ id: 'previous', status: 'completed', items: [] }] }],
  ['prior preview without turns', { preview: 'private-preview', turns: [] }],
  ['direct input unavailable', { canAcceptDirectInput: false }],
  ['unloaded thread', { status: { type: 'notLoaded' } }],
  ['attached thread', { attachedToThreadId: 'other-thread' }],
  ['child', { parentThreadId: 'parent' }],
  ['fork', { forkedFromId: 'origin' }],
  ['foreign root', { sessionId: 'private-root' }],
  ['spawn source', { source: spawn }],
  ['spawn nickname', { agentNickname: 'private-name' }],
  ['spawn role', { agentRole: 'private-role' }],
];

for (const [reason, change] of conflictingThreads) {
  test(`thread/start rejects ${reason} with matching route and workspace`, async t => {
    const run = await controls(t, { startedThread: change });
    const { input, launch } = await run.approve();
    await assert.rejects(async () => run.adapter.createSession(input));
    assert.equal(run.peer.writes('turn/start').length, 0);
    const receipt = parseCodexControlReceipt(launch.receipt());
    assert.equal(receipt.send, 'refused');
    assert.doesNotMatch(JSON.stringify(receipt), /private-(?:root|parent|name|role|preview)/u);
    assertNoTrustWrites(run);
  });

  for (const phase of ['before binding', 'after binding'] as const) {
    test(`thread/started rejects ${reason} ${phase} despite a clean reply`, async (t) => {
      const started = (id: string) => ({
        method: 'thread/started', params: { thread: { id, status: { type: 'idle' }, ...change } },
      });
      const run = await controls(t, { beforeOpening: (_, id) => phase === 'before binding' ? [started(id)] : [] });
      const { launch, input } = await run.approve();
      if (phase === 'before binding') await assert.rejects(async () => run.adapter.createSession(input));
      else {
        const session = await run.adapter.createSession(input);
        const child = run.peer.processes.find(entry => entry.purpose === 'session')!;
        child.scripted.push(started(session.binding.conversationId));
        await assert.rejects(submit(session));
        await session.close({ reason: 'other' });
      }
      assert.equal(run.peer.writes('turn/start').length, 0);
      assert.equal(launch.receipt().send, 'refused');
      assert.doesNotMatch(JSON.stringify(launch.receipt()), /private-(?:root|parent|name|role|preview)/u);
      assertNoTrustWrites(run);
    });
  }
}

test('sparse fresh roots accept empty previews and ignore unrelated child history', async (t) => {
  const startedThread = { source: 'appServer', turns: [], preview: '', canAcceptDirectInput: true, agentNickname: null, agentRole: null };
  const run = await controls(t, { startedThread, beforeOpening: (_, id): CodexAppServerInboundMessage[] => [
    { method: 'thread/started', params: { thread: {
      id, sessionId: id, model: null, attachedToThreadId: null, canAcceptDirectInput: null, turns: [],
    } } },
    { method: 'thread/started', params: { thread: { id, status: { type: 'idle' } } } },
    { method: 'thread/started', params: { thread: {
      id: 'unrelated', sessionId: id, source: spawn, model: 'other-model', parentThreadId: id, turns: [{ id: 'other', status: 'completed' }],
      preview: 'private-preview', agentRole: 'worker', agentNickname: 'private-name', canAcceptDirectInput: false,
    } } },
    { method: 'turn/completed', params: { threadId: 'unrelated', turn: { id: 'other', status: 'completed' } } },
  ] });
  const { receipt } = await run.execute();
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.invalidation, undefined);
  assert.equal(run.peer.writes('turn/start').length, 1);
});

for (const source of ['turn/start', 'turn/started', 'turn/completed', 'thread/started', 'thread/read'] as const) {
  test(`a foreign turn root on ${source} revokes controls despite a matching turn ID`, () => {
    const { threadId, turnId, active } = observationThread;
    const run = controlledObservation();
    run.dispatch();
    const turn = { id: turnId, rootTurnId: 'private-root', status: 'inProgress' };
    run.update({ model: active.model, modelProvider: active.modelProvider, effort: active.reasoningEffort });
    if (source === 'turn/start') run.watch.received({ id: 'request', result: { turn } });
    else run.reply();
    const thread = { ...active, turns: [turn] };
    if (source === 'thread/read') {
      run.watch.beginRead('read', new AbortController().signal);
      run.watch.received({ id: 'read', result: { thread } });
    } else if (source === 'thread/started') run.watch.received({ method: source, params: { thread } });
    else if (source !== 'turn/start') run.watch.received({ method: source, params: {
      threadId, turn: { ...turn, status: source === 'turn/completed' ? 'completed' : 'inProgress' },
    } });
    assert.equal(run.invalidated(), true);
    if (source !== 'turn/completed') run.boundary('turn/completed');
    const { legacy, receipt, reports } = run.finish('invalidated');
    assert.deepEqual(legacy, { kind: 'unavailable', reason: 'ambiguous_turn' });
    assert.equal(receipt.invalidation?.code, 'ambiguous');
    assert.equal(receipt.fields.find(field => field.field === 'reasoningEffort')?.outcome, 'unavailable');
    assert.deepEqual(reports, []);
    assert.doesNotMatch(JSON.stringify(receipt), /private-root/u);
  });
}

test('controlled turns allow omitted, null and self roots, and ordinary turns can continue a chain', () => {
  const { threadId, turnId, active } = observationThread;
  const threadSettings = { model: active.model, modelProvider: active.modelProvider, effort: active.reasoningEffort };
  for (const rootTurnId of [undefined, null, turnId]) {
    const run = controlledObservation();
    run.dispatch();
    const turn = { id: turnId, ...(rootTurnId !== undefined && { rootTurnId }) };
    run.watch.received({ id: 'request', result: { turn } });
    run.update(threadSettings);
    run.watch.received({ method: 'turn/completed', params: { threadId, turn } });
    const { legacy, receipt } = run.finish();
    assert.equal(legacy.kind, 'reported');
    assert.equal(receipt.invalidation, undefined);
    assert.equal(receipt.fields.find(field => field.field === 'reasoningEffort')?.outcome, 'matched');
  }
  const ordinary = createCodexTurnSelection(threadId, async () => null);
  const turn = { id: turnId, rootTurnId: 'prior-turn' };
  ordinary.start('request', { threadId });
  ordinary.receive({ id: 'request', result: { turn } });
  ordinary.receive({ method: 'thread/settings/updated', params: { threadId, threadSettings } });
  ordinary.receive({ method: 'turn/completed', params: { threadId, turn } });
  assert.equal(ordinary.report(turnId, 'unchecked').kind, 'reported');
});

test('a preview appearing after the authorized write does not invalidate the active turn', async t => {
  const run = await controls(t, { turn: ({ threadId }) => ({ afterReceipt: [
    { method: 'thread/started', params: { thread: {
      id: threadId, preview: 'private-preview', turns: [], status: { type: 'active', activeFlags: [] },
    } } },
    settings(threadId),
  ] }) });
  const { receipt } = await run.execute();
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.invalidation, undefined);
  assert.doesNotMatch(JSON.stringify(receipt), /private-preview/u);
});

for (const [scenario, environmentId, blocked] of [
  ['command before reply', 'remote-executor', true], ['permissions', 'remote-executor', true],
  ['second pending approval', 'local', true], ['remote connection', 'local', true],
  ['malformed command', 47, true], ['empty command', '', true], ['local', 'local', false],
  ['omitted', undefined, false], ['null', null, false], ['child', 'remote-executor', false],
] as const) {
  test(`a controlled approval checks its execution environment (${scenario})`, async t => {
    const end = Promise.withResolvers<void>();
    t.after(() => end.resolve());
    const permissions = scenario === 'permissions';
    const child = scenario === 'child';
    const early = scenario === 'command before reply';
    const run = await controls(t, { turn: ({ threadId, turnId }) => {
      const scope = { threadId: child ? 'child' : threadId, turnId: child ? 'child-turn' : turnId,
        itemId: 'action', startedAtMs: 1, ...(environmentId !== undefined && { environmentId }) };
      const request: CodexAppServerInboundMessage = permissions
        ? { id: 'pending', method: 'item/permissions/requestApproval', params: {
          ...scope, cwd: '/workspace', permissions: { network: { enabled: true } },
        } }
        : { id: 'pending', method: 'item/commandExecution/requestApproval', params: {
          ...scope, command: 'pnpm test', availableDecisions: ['accept', 'decline', 'cancel'],
        } };
      const spawned = { method: 'thread/started', params: { thread: { id: 'child', parentThreadId: threadId } } };
      return { terminalAfter: end.promise, beforeReceipt: early ? [request] : [],
        afterReceipt: [settings(threadId), ...(child ? [spawned] : []), ...(early ? [] : [request])] };
    } });
    const { input, launch } = await run.approve({ ...pair, access: { kind: 'sandbox', mode: 'read-only' } });
    const adapter = validateAgentProviderAdapter(run.instance.capabilities, run.adapter);
    const session = await adapter.createSession(input);
    const turn = session.startTurn(task);
    const read = () => settleWithin(Array.fromAsync(readProviderOutputs(turn.outputs)), 'the next boundary');
    const opened = (await read()).find(output => output.kind === 'event' && output.event.type === 'request.opened');
    assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
    const { requestId } = opened.event.payload.request;
    const select = (option: string) => ({ requestKind: 'approval', requestId, disposition: 'selected',
      optionId: parseAgentApprovalOptionId(option) } as const);
    const peer = run.peer.processes.find(entry => entry.purpose === 'session')!.scripted;
    const threadId = session.binding.conversationId;
    if (scenario === 'second pending approval') {
      const turnId = opened.event.providerRefs?.turnId;
      assert.ok(turnId);
      peer.push({ id: 'second', method: 'item/permissions/requestApproval', params: {
        threadId, turnId, itemId: 'permissions', startedAtMs: 2, environmentId: 'remote-executor',
        cwd: '/workspace', permissions: { network: { enabled: true } },
      } });
      peer.push({ method: 'serverRequest/resolved', params: { threadId, requestId: 'second' } });
    }
    if (scenario === 'remote connection') {
      peer.push({ method: 'thread/environment/connected', params: { threadId, environmentId: 'remote-executor' } });
    }
    const grant = await turn.resolveRequest({ resolution: select(permissions ? 'turn' : 'accept') });
    const replies = () => peer.sentMessages.filter(frame => 'id' in frame && frame.id === 'pending');
    if (blocked) {
      assert.equal(grant.status, 'rejected');
      assert.equal(grant.requestState, 'pending');
      assert.equal(grant.error.code, 'codex_verification_refused');
      assert.deepEqual(replies(), []);
      const answer = await turn.resolveRequest({ resolution: permissions
        ? { requestKind: 'approval', requestId, disposition: 'canceled' } : select('decline') });
      assert.equal(answer.status, 'delivered');
    } else assert.equal(grant.status, 'delivered');
    assert.deepEqual(replies(), [{ id: 'pending', result: permissions ? { permissions: {} } : { decision: blocked ? 'decline' : 'accept' } }]);
    end.resolve();
    assert.equal(report(await read()).admission, blocked ? 'invalidated' : 'checked_before_send');
    await session.close({ reason: 'other' });
    await run.instance.dispose();
    const receipt = parseCodexControlReceipt(launch.receipt());
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.cleanup, 'confirmed');
    if (scenario === 'remote connection') assert.equal(receipt.invalidation?.code, 'stale');
    else if (blocked) assert.equal(receipt.invalidation?.field, 'access');
    else assert.equal(receipt.invalidation, undefined);
    assert.doesNotMatch(JSON.stringify(receipt), /remote-executor/u);
  });
}

test('a conflicting executor revokes the pending grant at ingress without exposing private IDs', () => {
  const { threadId, turnId } = observationThread;
  const run = controlledObservation();
  run.dispatch();
  run.reply();
  function request(id: string, method: string, environmentId: string) {
    run.watch.received({ id, method, params: { threadId, turnId, environmentId } });
  }
  request('first', 'item/commandExecution/requestApproval', 'local');
  request('registration', 'mcpServer/elicitation/request', 'remote-registration');
  assert.equal(run.invalidated(), false);
  request('second', 'item/permissions/requestApproval', 'remote-executor');
  request('third', 'item/commandExecution/requestApproval', 'local');
  assert.equal(run.invalidated(), true);
  run.boundary('turn/completed');
  const { receipt } = run.finish('invalidated');
  assert.equal(receipt.invalidation?.field, 'access');
  assert.doesNotMatch(JSON.stringify(receipt), /remote-executor|remote-registration/u);
});

test('a live thread/read from a different tree cannot confirm the turn even with matching settings', async t => {
  const end = Promise.withResolvers<void>();
  const run = await controls(t, {
    turn: () => ({ terminalAfter: end.promise }),
    reads: { 'thread/read': ({ params }) => ({ result: { thread: {
      id: String(params.threadId), sessionId: 'private-root', status: { type: 'active', activeFlags: [] },
      modelProvider: 'openai', ...pair, turns: [],
    } } }) },
  });
  const pending = run.execute();
  try {
    await waitUntil(() => run.peer.receipts('thread/read').length === 1, 'a correlated active thread reply');
  } finally {
    end.resolve();
  }
  const { outputs, receipt } = await pending;
  const selection = report(outputs);
  assert.equal(selection.kind, 'unavailable');
  assert.equal(selection.admission, 'invalidated');
  assert.equal(receipt.invalidation?.code, 'stale');
  assert.equal(receipt.fields.find(field => field.field === 'reasoningEffort')?.outcome, 'unavailable');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.doesNotMatch(JSON.stringify(receipt), /private-root/u);
});

for (const key of [false, true]) {
  const route = key ? 'api_key' : 'chatgpt';
  for (const scenario of ['none', 'unrelated', 'exact', 'untrusted', 'fresh with preferences'] as const) {
    test(`${route} starts the approved writable thread in the pinned process directory (${scenario})`, async (t) => {
      const preferences = scenario === 'fresh with preferences';
      const trust = preferences ? 'none' : scenario;
      const run = await fixture(t, key, { trust });
      const { peer, workingDirectory, launches } = run;
      const chosen = preferences ? { ...selection, webSearch: 'disabled', imageGeneration: false } as const : selection;
      const { receipt } = await run.execute(chosen, ['access', 'approvalPolicy', 'approvalsReviewer', 'model']);
      assert.equal(launches.filter(({ purpose }) => purpose === 'session').length, 1);
      assert.ok(launches.some(({ purpose }) => purpose === 'probe'));
      for (const { cwd, args } of launches) {
        assert.equal(cwd, workingDirectory);
        assert.deepEqual(args, [
          ...(key ? ['-c', 'cli_auth_credentials_store="ephemeral"', '-c', 'openai_base_url="https://api.openai.com/v1"'] : []),
          'app-server', '--listen', 'stdio://',
        ]);
      }
      assert.equal(peer.writes('thread/start').length, 1);
      const { serviceName, historyMode, ...start } = peer.writes('thread/start')[0]!.params!;
      assert.equal(typeof serviceName, 'string');
      assert.equal(historyMode, key ? 'legacy' : undefined);
      assert.deepEqual(start, {
        model: pair.model, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user',
        ...(preferences && { config: { web_search: 'disabled', 'features.image_generation': false } }),
      });
      assert.equal(peer.writes('turn/start').length, 1);
      const { input, ...turn } = peer.writes('turn/start')[0]!.params!;
      assert.ok(Array.isArray(input) && input.length === 1);
      assert.deepEqual(turn, {
        cwd: workingDirectory, threadId: receipt.ids.sessionId, model: pair.model, effort: pair.reasoningEffort,
        approvalPolicy: 'on-request', approvalsReviewer: 'user',
      });
      assertNoTrustWrites(run, receipt.ids.sessionId);
      assert.equal(receipt.runtime?.route, route);
      assert.equal(receipt.fields.find(({ field }) => field === 'access')?.outcome, 'matched');
      assert.equal(receipt.terminal, 'completed');
      assert.equal(receipt.cleanup, 'confirmed');
      assert.deepEqual(parseCodexControlReceipt(receipt), receipt);
      assert.doesNotMatch(JSON.stringify(receipt), /controlled-codex-|other-workspace|config\.toml/u);
    });
  }

  for (const denied of [
    'policy', 'profile restriction', 'enabled project', 'disabled project', 'self-trust', 'unknown layer', 'unknown trust',
    'inherited', 'extra roots', 'network',
  ] as const) {
    test(`${route} refuses a writable request before opening (${denied})`, async (t) => {
      const sources: Sources = {};
      if (denied === 'enabled project') sources.project = 'enabled';
      if (denied === 'disabled project') sources.project = 'disabled';
      if (denied === 'self-trust' || denied === 'unknown trust') sources.project = denied;
      if (denied === 'unknown layer') sources.project = 'unknown';
      if (denied === 'inherited') sources.values = { sandbox_mode: 'workspace-write' };
      if (denied === 'extra roots') sources.values = { sandbox_workspace_write: { writable_roots: ['/extra'] } };
      if (denied === 'network') sources.values = { sandbox_workspace_write: { network_access: true } };
      const requirements: CodexJsonObject = {
        ...(denied === 'policy' && { allowedSandboxModes: ['read-only'] }),
        ...(denied === 'profile restriction' && { allowedPermissionProfiles: { ':workspace': false } }),
      };
      const run = await fixture(t, key, sources, requirements);
      const input = await run.choose(denied === 'inherited' ? pair : selection);
      const result = run.controller.prepare(input);
      assert.equal(result.kind, 'rejected');
      assert.equal(result.reason.field, 'access');
      assert.equal(run.peer.writes('thread/start').length, 0);
      assert.equal(run.peer.writes('turn/start').length, 0);
      assertNoTrustWrites(run);
    });
  }

  for (const [reason, response] of [
    ['substituted profile', { activePermissionProfile: { id: ':read-only' } }],
    ['read-only fallback', { sandbox: { type: 'readOnly', networkAccess: false } }],
    ['additional writable roots', { sandbox: { ...workspace, writableRoots: ['/unapproved'] } }],
    ['unexpected runtime root', { runtimeWorkspaceRoots: ['/other'] }],
    ['empty runtime roots', { runtimeWorkspaceRoots: [] }],
    ['malformed runtime roots', { runtimeWorkspaceRoots: null }],
    ['different effective directory', { cwd: '/another' }],
  ] as const) {
    test(`${route} refuses ${reason} before delivering input`, async (t) => {
      const run = await fixture(t, key, {}, null, response);
      const { input, launch } = await run.approve(selection);
      await assert.rejects(async () => run.adapter.createSession(input));
      assert.equal(run.peer.writes('thread/start').length, 1);
      assert.equal(run.peer.writes('turn/start').length, 0);
      assert.equal(launch.receipt().send, 'refused');
      assertNoTrustWrites(run);
    });
  }

  for (const mismatch of ['executor', 'roots'] as const) {
    test(`${route} latches conflicting ${mismatch} in thread/started before a clean opening reply`, async (t) => {
      const run = await controls(t, {
        key, opening: { sandbox: workspace, activePermissionProfile: null },
        beforeOpening: (_, id) => [{
          method: 'thread/started', params: { thread: {
            id, cwd, modelProvider: 'openai', status: { type: 'idle' }, turns: [],
            environments: [{
              environmentId: mismatch === 'executor' ? 'remote' : 'local',
              cwd, runtimeWorkspaceRoots: mismatch === 'roots' ? [cwd, '/other'] : [cwd],
            }],
          } },
        }],
      });
      const cwd = run.workingDirectory;
      const { input, launch } = await run.approve(selection, ['access']);
      await assert.rejects(async () => run.adapter.createSession(input));
      assert.equal(run.peer.writes('thread/start').length, 1);
      assert.equal(run.peer.writes('turn/start').length, 0);
      assert.equal(launch.receipt().send, 'refused');
      assertNoTrustWrites(run);
    });
  }

  for (const stage of ['opening', 'send'] as const) {
    test(`${route} rejects source drift before ${stage} with an otherwise identical menu`, async (t) => {
      const sources: Sources = {};
      const run = await fixture(t, key, sources);
      const { input, launch } = await run.approve(selection);
      if (stage === 'opening') {
        sources.revision = 'd';
        await assert.rejects(async () => run.adapter.createSession(input));
      } else {
        const session = await run.adapter.createSession(input);
        sources.revision = 'd';
        await assert.rejects(submit(session));
        await session.close({ reason: 'other' });
      }
      assert.equal(run.peer.writes('thread/start').length, stage === 'opening' ? 0 : 1);
      assert.equal(run.peer.writes('turn/start').length, 0);
      assert.equal(launch.receipt().send, 'refused');
      assertNoTrustWrites(run);
    });
  }
}
