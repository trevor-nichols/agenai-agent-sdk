// ------------------------------------------------------------------------------------------------
//                controlledAdmission.test.ts - One authorized native opening and primary input
// ------------------------------------------------------------------------------------------------

import { guardedHome } from './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { isAgentProviderSessionUsable, validateAgentProviderAdapter } from '@agen-ai/agent-runtime';

import { parseCodexControlReceipt } from '../src/index.js';
import { configuration, controls, model, pair, secondModel, settings } from './support/controlledPeer.js';
import { readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { report, snapshot, turnActivity } from './support/selectionTurn.js';
import { mode } from './support/turnPlanCodex.js';
import { verificationAccount } from './support/verificationPeer.js';
import { submit, task } from './support/verifiedSession.js';

const profile = { kind: 'profile', id: ':read-only' } as const;
const readOnly = { kind: 'sandbox', mode: 'read-only' } as const;
const priority = { kind: 'listed', id: 'priority' } as const;

for (const key of [false, true]) {
  test(`a ${key ? 'key' : 'ChatGPT'} approval sends the dispatch model once and leaves inherited choices absent`, async (t) => {
    const { execute, peer, workingDirectory } = await controls(t, { key });
    const { outputs, launch, receipt } = await execute(pair, ['model']);
    assert.equal(launch.proposal.runtime.route, key ? 'api_key' : 'chatgpt');
    assert.equal(launch.proposal.runtime.version, '1.234.5');
    assert.ok(Object.isFrozen(launch.proposal.selection));
    assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [output.event.payload.outcome] : []), ['completed']);
    assert.equal(peer.writes('thread/start').length, 1);
    const { serviceName, historyMode, ...opening } = peer.writes('thread/start')[0]!.params!;
    assert.equal(typeof serviceName, 'string');
    assert.ok(historyMode === undefined || historyMode === 'legacy');
    assert.deepEqual(opening, { cwd: workingDirectory, model: pair.model });
    assert.equal(peer.writes('turn/start').length, 1);
    const { input, ...turn } = peer.writes('turn/start')[0]!.params!;
    assert.ok(Array.isArray(input) && input.length === 1);
    assert.deepEqual(turn, {
      cwd: workingDirectory, threadId: receipt.ids.sessionId, model: pair.model, effort: pair.reasoningEffort,
    });
    assert.equal(receipt.send, 'settled');
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.cleanup, 'confirmed');
    assert.equal(receipt.fields.find((row) => row.field === 'reasoningEffort')?.outcome, 'matched');
    assert.deepEqual(parseCodexControlReceipt(JSON.parse(JSON.stringify(receipt))), receipt);
    assert.doesNotMatch(JSON.stringify([launch.configuration, receipt]), /private-revision|user-one|workspace-one|sk-synthetic|Continue\./u);
    peer.assertClosed();
  });
}

test('explicit profile, approval pair, tier and Default survive exactly on their respective requests', async (t) => {
  const { peer, execute } = await controls(t, {
    opening: { approvalsReviewer: 'auto_review' },
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, {
      approvalsReviewer: 'auto_review', activePermissionProfile: { id: profile.id }, collaborationMode: mode('default', pair.model, 'low'),
    })] }),
  });
  const { receipt } = await execute({
    ...pair, access: profile, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review', serviceTier: priority, collaboration: 'default',
  }, ['approvalPolicy', 'approvalsReviewer', 'access', 'serviceTier']);
  const opening = peer.writes('thread/start')[0]!.params!;
  const turn = peer.writes('turn/start')[0]!.params!;
  for (const params of [opening, turn]) {
    assert.equal(params.permissions, profile.id);
    assert.equal(params.approvalPolicy, 'on-request');
    assert.equal(params.approvalsReviewer, 'auto_review');
    assert.equal(params.sandbox, undefined);
    assert.equal(params.sandboxPolicy, undefined);
  }
  assert.equal(opening.serviceTier, 'priority');
  assert.equal(turn.serviceTier, undefined);
  assert.equal(turn.serviceTierForTurn, undefined);
  assert.deepEqual(turn.collaborationMode, mode('default', pair.model, 'low'));
  assert.deepEqual(parseCodexControlReceipt(receipt), receipt);
});

test('Plan uses the agreed preset, an explicit standard tier and sandbox are opening-only', async (t) => {
  const { execute, peer } = await controls(t, {
    opening: { serviceTier: 'default', approvalPolicy: 'never' },
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, {
      effort: 'medium', serviceTier: 'default', approvalPolicy: 'never', collaborationMode: mode('plan', pair.model, 'medium'),
    })] }),
  });
  const { launch } = await execute({
    ...pair, reasoningEffort: 'medium', access: readOnly, approvalPolicy: 'never', serviceTier: { kind: 'standard' }, collaboration: 'plan',
  });
  assert.equal(launch.interactionMode, 'plan');
  const opening = peer.writes('thread/start')[0]!.params!;
  const turn = peer.writes('turn/start')[0]!.params!;
  assert.equal(opening.sandbox, 'read-only');
  assert.equal(opening.serviceTier, 'default');
  assert.equal(turn.permissions, undefined);
  assert.equal(turn.sandboxPolicy, undefined);
  assert.equal(turn.serviceTier, undefined);
  assert.equal(turn.approvalPolicy, 'never');
  assert.equal(turn.approvalsReviewer, undefined);
  assert.deepEqual(turn.collaborationMode, mode('plan', pair.model, 'medium'));
  assert.equal(turn.effort, 'medium');
});

test('ineligible, ambiguous or premature claims stop in preparation', async (t) => {
  const { choose, controller, peer } = await controls(t);
  const input = await choose();
  for (const selection of [
    { ...pair, model: model.id }, { ...pair, model: secondModel.model }, { model: pair.model },
    { ...pair, collaboration: 'plan' }, { ...pair, approvalPolicy: 'never', approvalsReviewer: 'user' },
    { ...pair, approvalsReviewer: 'auto_review' }, { ...pair, access: { ...profile, mode: 'read-only' } },
    { ...pair, access: { kind: 'profile', id: ':danger-full-access' } },
    { ...pair, access: { kind: 'profile', id: ':workspace' } },
    { ...pair, serviceTier: null }, { ...pair, serviceTier: { kind: 'listed', id: 'unlisted' } },
    { ...pair, serviceTier: { kind: 'standard', id: 'priority' } },
  ]) {
    const rejection = controller.prepare({ ...input, selection: JSON.parse(JSON.stringify(selection)) });
    assert.equal(rejection.kind, 'rejected', JSON.stringify(selection));
    assert.equal(rejection.receipt.send, 'refused');
  }
  assert.equal(controller.prepare({ ...input, requireBeforeInput: ['reasoningEffort'] }).kind, 'rejected');
  assert.equal(peer.writes('thread/start').length, 0);
  assert.equal(peer.writes('turn/start').length, 0);
});

for (const change of ['account', 'layers', 'policy', 'authority', 'session', 'directory', 'copy', 'revoked', 'selectors'] as const) {
  test(`pre-open checks refuse a changed binding or consent (${change})`, async (t) => {
    const { approve, adapter, peer, host, approvals } = await controls(t, { reads: {
      'account/read': ({ purpose }) => ({ result: verificationAccount(change === 'account' && purpose === 'session' ? 'other' : 'user-one', 'workspace-one') }),
      'config/read': ({ purpose }) => configuration({ revision: change === 'layers' && purpose === 'session' ? 'b' : 'a' }),
      'configRequirements/read': ({ purpose }) => ({ result: { requirements: change === 'policy' && purpose === 'session' ? {} : null } }),
    } });
    const { launch, input } = await approve();
    if (change === 'authority') host.authority = 'other';
    if (change === 'session') {
      input.sessionId = parseAgentSessionId('another-session');
      approvals.set(input.sessionId, launch.approval);
    }
    if (change === 'directory') input.workingDirectory = guardedHome()!;
    if (change === 'copy') approvals.set(input.sessionId, { ...launch.approval });
    if (change === 'revoked') approvals.clear();
    if (change === 'selectors') {
      assert.equal(input.configuration.kind, 'selected');
      input.configuration = { ...input.configuration, selections: [] };
    }
    await assert.rejects(async () => adapter.createSession(input));
    assert.equal(peer.writes('thread/start').length, 0);
    assert.equal(peer.writes('turn/start').length, 0);
  });
}

for (const [label, opening] of [
  ['substituted profile', { activePermissionProfile: { id: ':workspace' } }],
  ['dropped tier', { serviceTier: null }],
  ['fallback model', { model: secondModel.model }],
  ['other cwd', { cwd: '/different' }],
  ['network-enabled sandbox', { sandbox: { type: 'readOnly', networkAccess: true } }],
  ['child thread', { thread: { id: 'child', parentThreadId: 'parent' } }],
] as const) {
  test(`an accepted opening with ${label} never receives input`, async (t) => {
    const { approve, adapter, peer } = await controls(t, { opening });
    const { input, launch } = await approve({ ...pair, access: profile, serviceTier: priority });
    await assert.rejects(async () => adapter.createSession(input));
    assert.equal(peer.writes('thread/start').length, 1);
    assert.equal(peer.writes('turn/start').length, 0);
    assert.equal(launch.receipt().send, 'refused');
    assert.deepEqual(parseCodexControlReceipt(launch.receipt()), launch.receipt());
  });
}

test('abort while thread/start is pending retires the approval without a second attempt', async (t) => {
  const held = Promise.withResolvers<void>();
  const { approve, adapter, peer } = await controls(t, { openingAfter: held.promise });
  const { input } = await approve();
  const abort = new AbortController();
  const pending = Promise.resolve(adapter.createSession({ ...input, signal: abort.signal }));
  try {
    await waitUntil(() => !!peer.writes('thread/start').length, 'thread/start');
    abort.abort();
    await assert.rejects(settleWithin(pending, 'canceled opening'));
    await assert.rejects(async () => adapter.createSession(input));
    assert.equal(peer.writes('thread/start').length, 1);
    assert.equal(peer.writes('turn/start').length, 0);
  } finally {
    held.resolve();
  }
});

test('simultaneous claims cannot duplicate the opening or replay the primary send', async (t) => {
  const { approve, adapter, peer } = await controls(t);
  const { input } = await approve();
  const results = await Promise.allSettled([0, 1].map(async () => adapter.createSession(input)));
  const sessions = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  assert.equal(sessions.length, 1);
  const session = sessions[0]!;
  await submit(session);
  await assert.rejects(submit(session, { turnId: parseAgentTurnId('another') }));
  await session.close({ reason: 'other' });
  await assert.rejects(async () => adapter.createSession(input));
  assert.equal(peer.writes('thread/start').length, 1);
  assert.equal(peer.writes('turn/start').length, 1);
});

for (const change of ['mode', 'source reload', 'during callback', 'early settings'] as const) {
  test(`${change} invalidates the prepared first send`, async (t) => {
    let changed = false;
    const { approve, adapter, peer, host } = await controls(t, { reads: {
      'config/read': () => configuration({ revision: changed ? 'b' : 'a' }),
    } });
    const { input, launch } = await approve();
    const session = await adapter.createSession(input);
    if (change === 'source reload') changed = true;
    if (change === 'early settings') {
      const child = peer.processes.find((entry) => entry.purpose === 'session')!;
      child.scripted.push(settings(session.binding.conversationId, { model: secondModel.model }));
      child.scripted.push(settings(session.binding.conversationId));
    }
    await assert.rejects(submit(session, {
      interactionMode: change === 'mode' ? 'plan' : launch.interactionMode,
      onProviderExecutionStarted() {
        if (change === 'during callback') host.authority = 'changed-during-callback';
      },
    }));
    assert.equal(peer.writes('turn/start').length, 0);
    await session.close({ reason: 'other' });
  });
}

for (const stage of ['before binding', 'at send'] as const) {
  test(`a conflicting collaboration model ${stage} prevents input despite a correction`, async t => {
    const conflict = { collaborationMode: mode('default', secondModel.model, pair.reasoningEffort) };
    const restored = { collaborationMode: mode('default', pair.model, pair.reasoningEffort) };
    const run = await controls(t, {
      beforeOpening: (_, threadId) => stage === 'before binding' ? [
        { method: 'thread/settings/updated', params: { threadId, threadSettings: conflict } },
        settings(threadId, restored),
      ] : [],
    });
    const { input, launch } = await run.approve();
    if (stage === 'before binding') await assert.rejects(async () => run.adapter.createSession(input));
    else {
      const session = await run.adapter.createSession(input);
      const child = run.peer.processes.find(entry => entry.purpose === 'session')!.scripted;
      await assert.rejects(submit(session, { onProviderExecutionStarted() {
        child.push(settings(session.binding.conversationId, conflict));
        child.push(settings(session.binding.conversationId, restored));
      } }));
      await session.close({ reason: 'other' });
    }
    assert.equal(launch.receipt().send, 'refused');
    assert.equal(run.peer.writes('turn/start').length, 0);
  });
}

test('opening mode and effort remain defaults when the collaboration model matches', async t => {
  const run = await controls(t, { beforeOpening: (_, threadId) => [
    settings('other', { collaborationMode: mode('plan', secondModel.model, 'medium') }),
    settings(threadId, { effort: 'medium', collaborationMode: mode('plan', pair.model, 'medium') }),
  ] });
  const { receipt } = await run.execute({ ...pair, collaboration: 'default' });
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.invalidation, undefined);
  assert.deepEqual(run.peer.writes('turn/start')[0]?.params?.collaborationMode, mode('default', pair.model, pair.reasoningEffort));
});

test('an approval that expires after opening cannot authorize a send', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { adapter, approve, peer } = await controls(t);
  const { launch, input } = await approve();
  const session = await adapter.createSession(input);
  t.mock.timers.setTime(launch.proposal.expiresAtMs + 1);
  await assert.rejects(submit(session));
  assert.equal(peer.writes('turn/start').length, 0);
  assert.equal(launch.receipt().send, 'refused');
  await session.close({ reason: 'other' });
});

// The consumer is paused at an approval. The transport can still observe changes, including
// a correction or a change inside the callback immediately before the native reply.
for (const [scenario, change, conflict] of [
  ['network', { sandboxPolicy: { type: 'readOnly', networkAccess: true } }, 'access'],
  ['profile', { activePermissionProfile: { id: ':workspace' } }, 'access'],
  ['policy', { approvalPolicy: 'never' }, 'approvalPolicy'],
  ['reviewer', { approvalsReviewer: 'auto_review' }, 'approvalsReviewer'],
  ['inherited policy', { approvalPolicy: 'never' }, 'approvalPolicy'],
  ['inherited reviewer', { approvalsReviewer: 'auto_review' }, 'approvalsReviewer'],
  ['workspace', { environments: [{ environmentId: 'local', cwd: '/other', runtimeWorkspaceRoots: ['/other'] }] }, 'access'],
  ['model provider', { modelProvider: 'other-provider' }, 'model'],
  ['turn snapshot', { model: 'other-model' }, 'model'],
  ['turn snapshot after idle', { model: 'other-model' }, 'model'],
  ['competing before receipt', {}, 'ambiguity'],
  ['competing before snapshot', {}, 'ambiguity'],
  ['competing in one snapshot', {}, 'ambiguity'],
  ['competing alone', {}, 'ambiguity'],
  ['malformed snapshot', {}, 'ambiguity'],
  ['foreign turn root', {}, 'ambiguity'],
  ['foreign request before receipt', {}, 'ambiguity'],
  ['foreign request after receipt', {}, 'ambiguity'],
  ['matching request before receipt', {}, undefined],
  ['child request', {}, undefined],
  ['foreign start before receipt', { method: 'item/started' }, 'ambiguity'],
  ['foreign completion before receipt', { method: 'item/completed' }, 'ambiguity'],
  ['foreign delta before receipt', { method: 'item/agentMessage/delta' }, 'ambiguity'],
  ['foreign start after receipt', { method: 'item/started' }, 'ambiguity'],
  ['foreign completion after receipt', { method: 'item/completed' }, 'ambiguity'],
  ['foreign delta after receipt', { method: 'item/agentMessage/delta' }, 'ambiguity'],
  ['foreign prediction before receipt', { method: 'thread/prediction/updated' }, 'ambiguity'],
  ['foreign prediction after receipt', { method: 'thread/prediction/updated' }, 'ambiguity'],
  ['foreign unread turn before receipt', { method: 'thread/readState/changed' }, 'ambiguity'],
  ['foreign unread turn after receipt', { method: 'thread/readState/changed' }, 'ambiguity'],
  ['foreign callback before receipt', { method: 'item/tool/call' }, 'ambiguity'],
  ['foreign callback after receipt', { method: 'item/tool/call' }, 'ambiguity'],
  ['matching callback before receipt', { method: 'item/tool/call' }, undefined],
  ['child callback', { method: 'item/tool/call' }, undefined],
  ['matching start before receipt', { method: 'item/started' }, undefined],
  ['child completion', { method: 'item/completed' }, undefined],
  ['foreign root', { sessionId: 'private-root' }, 'lineage'],
  ['agent nickname', { agentNickname: 'private-name' }, 'lineage'],
  ['agent role', { agentRole: 'private-role' }, 'lineage'],
  ['no direct input', { canAcceptDirectInput: false }, 'lineage'],
  ['unloaded snapshot', { status: { type: 'notLoaded' } }, 'lineage'],
  ['thread/closed', {}, 'unloaded'],
  ['thread/deleted', {}, 'unloaded'],
  ['notLoaded', {}, 'unloaded'],
  ['other closure', {}, undefined],
  ['other thread', { approvalPolicy: 'never' }, undefined],
  ['model report', { model: 'other-model', effort: 'high', serviceTier: null }, undefined],
  ['collaboration model report', { collaborationMode: mode('default', secondModel.model, pair.reasoningEffort) }, undefined],
] as const) {
  test(`a pending controlled grant checks live permission scope (${scenario})`, async t => {
    const end = Promise.withResolvers<void>();
    t.after(() => end.resolve());
    const { instance, approve, peer } = await controls(t, { turn: ({ threadId, turnId }) => {
      const early = scenario.endsWith('before receipt') && scenario !== 'competing before receipt';
      const subagent = scenario === 'child request';
      const request = { id: 'pending', method: 'item/commandExecution/requestApproval', params: {
        threadId: subagent ? 'child' : threadId, turnId: scenario.startsWith('foreign request') || subagent ? 'foreign-turn' : turnId,
        itemId: 'command', command: 'pnpm test', availableDecisions: ['accept', 'decline', 'cancel'],
      } };
      const spawned = { method: 'thread/started', params: { thread: { id: 'child', parentThreadId: threadId } } };
      const activity = 'method' in change && early
        ? [turnActivity(change.method, threadId, conflict ? 'foreign-turn' : turnId)] : [];
      return {
        terminalAfter: end.promise,
        beforeReceipt: scenario === 'competing before receipt'
          ? [snapshot(threadId, 'foreign-turn'), snapshot(threadId, turnId)] : early ? [request, ...activity] : [],
        afterReceipt: [settings(threadId), ...(scenario.startsWith('child ') ? [spawned] : []), ...(early ? [] : [request])],
      };
    } });
    const { launch, input } = await approve(scenario.startsWith('inherited') ? pair : {
      ...pair, access: readOnly, approvalPolicy: 'on-request', approvalsReviewer: 'user', serviceTier: priority,
    });
    const adapter = validateAgentProviderAdapter(instance.capabilities, instance.adapter);
    const session = await adapter.createSession(input);
    const turn = session.startTurn(task);
    const read = () => settleWithin(Array.fromAsync(readProviderOutputs(turn.outputs)), 'the next turn boundary');
    const opened = (await read()).find(output => output.kind === 'event' && output.event.type === 'request.opened');
    assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
    if (scenario === 'child request') assert.equal(opened.event.providerRefs?.conversationId, 'child');
    const { requestId } = opened.event.payload.request;
    const child = peer.processes.find(entry => entry.purpose === 'session')!.scripted;
    const threadId = scenario === 'other thread' ? 'other' : session.binding.conversationId;
    const update = () => {
      if (scenario.includes('request') || scenario.endsWith('before receipt')) return;
      if ('method' in change) {
        child.push(turnActivity(change.method, scenario.startsWith('child ') ? 'child' : threadId, 'foreign-turn'));
        return;
      }
      if (conflict === 'unloaded' || scenario === 'other closure') {
        if (scenario === 'other closure') child.push({ method: 'thread/closed', params: { threadId: 'other' } });
        else if (scenario === 'notLoaded') {
          child.push({ method: 'thread/status/changed', params: { threadId, status: { type: 'notLoaded' } } });
        } else child.push({ method: scenario, params: { threadId } });
        child.push({ method: 'thread/status/changed', params: { threadId, status: { type: 'active', activeFlags: [] } } });
        return;
      }
      if (conflict === 'ambiguity') {
        const id = opened.event.providerRefs?.turnId;
        assert.ok(id);
        if (scenario === 'foreign turn root') {
          child.push({ method: 'thread/started', params: { thread: {
            id: threadId, status: { type: 'active' }, turns: [{ id, rootTurnId: 'foreign-turn', status: 'inProgress' }],
          } } });
          return;
        }
        const competing = snapshot(threadId, scenario === 'malformed snapshot' ? null : 'foreign-turn');
        if (scenario === 'competing in one snapshot') {
          competing.params.thread.turns.push({ id, status: 'inProgress' });
        }
        child.push(competing);
        if (scenario === 'competing before snapshot') child.push(snapshot(threadId, id));
        return;
      }
      if (scenario === 'turn snapshot' || scenario === 'turn snapshot after idle') {
        const id = opened.event.providerRefs?.turnId;
        assert.ok(id);
        if (scenario === 'turn snapshot after idle') {
          child.push({ method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } });
        }
        child.push(snapshot(threadId, id, change.model));
        child.push(settings(threadId));
        return;
      }
      if (conflict === 'lineage') {
        const thread = { id: threadId, status: { type: 'active', activeFlags: [] } };
        child.push({ method: 'thread/started', params: { thread: { ...thread, ...change } } });
        child.push({ method: 'thread/started', params: { thread: { ...thread, sessionId: threadId } } });
        return;
      }
      child.push(settings(threadId, change));
      child.push(settings(threadId));
    };
    if (scenario !== 'profile') update();
    const select = (option: string) => ({
      requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(option),
    } as const);
    const grant = await turn.resolveRequest({
      resolution: select('accept'), ...(scenario === 'profile' && { onProviderExecutionStarted: update }),
    });
    const replies = () => child.sentMessages.filter(frame => 'id' in frame && frame.id === 'pending');
    const cancel = scenario === 'profile' || scenario === 'foreign delta after receipt';
    if (conflict) {
      assert.equal(grant.status, 'rejected');
      assert.equal(grant.requestState, 'pending');
      assert.equal(grant.error.code, 'codex_verification_refused');
      assert.deepEqual(replies(), []);
      assert.ok(isAgentProviderSessionUsable(session));
      const answer = await turn.resolveRequest({
        resolution: cancel ? { requestKind: 'approval', requestId, disposition: 'canceled' } : select('decline'),
      });
      assert.equal(answer.status, 'delivered');
    } else assert.equal(grant.status, 'delivered');
    assert.deepEqual(replies(), [{ id: 'pending', result: { decision: conflict ? cancel ? 'cancel' : 'decline' : 'accept' } }]);
    assert.equal(launch.receipt().invalidation, undefined);
    end.resolve();
    const outputs = await read();
    assert.deepEqual(outputs.flatMap(output => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [output.event.payload.outcome] : []), ['completed']);
    await session.close({ reason: 'other' });
    await instance.dispose();
    const receipt = parseCodexControlReceipt(launch.receipt());
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.cleanup, 'confirmed');
    if ('method' in change && change.method === 'item/tool/call') {
      assert.deepEqual(child.sentMessages.filter(frame => 'id' in frame && frame.id === 'tool-callback'), [
        { id: 'tool-callback', result: { success: false, contentItems: [
          { type: 'inputText', text: 'No client handler is registered for this dynamic tool in this session.' },
        ] } },
      ]);
      assert.doesNotMatch(JSON.stringify(receipt), /tool-callback|tool-call|private-query/u);
    }
    if (conflict === 'ambiguity') {
      assert.deepEqual(report(outputs), { kind: 'unavailable', reason: 'ambiguous_turn' });
      assert.equal(receipt.invalidation?.code, 'ambiguous');
      if (scenario.startsWith('foreign ')) assert.deepEqual(receipt.ids, { sessionId: threadId });
      assert.equal(receipt.observations.some(fact => fact.kind === 'reported' && fact.source !== 'thread/start'), false);
      assert.deepEqual(receipt.observations.filter(fact => fact.kind === 'conflict'), scenario.startsWith('competing before')
        ? [{ kind: 'conflict', field: 'model', source: 'thread/started', timing: 'during_run' }] : []);
      assert.doesNotMatch(JSON.stringify(receipt), /private-model|foreign-turn/u);
      assert.equal(peer.writes('thread/read').length, 0);
    } else if (conflict === 'lineage' || conflict === 'unloaded') {
      assert.equal(receipt.invalidation?.code, 'stale');
      assert.doesNotMatch(JSON.stringify(receipt), /private-(root|role|name)/u);
    } else if (conflict) {
      assert.equal(receipt.invalidation?.field, conflict);
      assert.equal(receipt.fields.find(entry => entry.field === conflict)?.outcome, 'mismatch');
    }
    if (!conflict && 'method' in change) assert.equal(report(outputs).kind, 'reported');
    if (scenario.endsWith('model report')) assert.equal(receipt.fields.find(entry => entry.field === 'model')?.outcome, 'mismatch');
    if (!conflict && !scenario.endsWith('model report')) assert.equal(receipt.invalidation, undefined);
    peer.assertClosed();
  });
}

test('lost receipt leaves delivery uncertain and permanently fences replay', async (t) => {
  const held = Promise.withResolvers<void>();
  const { adapter, approve, peer, instance } = await controls(t, { turn: () => ({ receiptAfter: held.promise }) });
  const { launch, input } = await approve();
  const session = await adapter.createSession(input);
  try {
    const pending = assert.rejects(submit(session));
    await waitUntil(() => !!peer.writes('turn/start').length, 'a dispatched turn');
    peer.processes.find((entry) => entry.purpose === 'session')!.scripted.exit(1);
    await pending;
    await assert.rejects(submit(session, { turnId: parseAgentTurnId('retry') }));
    await session.close({ reason: 'other' });
    await instance.dispose();
    assert.equal(peer.writes('turn/start').length, 1);
    assert.equal(peer.receipts('turn/start').length, 0);
    assert.equal(parseCodexControlReceipt(launch.receipt()).send, 'uncertain');
  } finally {
    held.resolve();
  }
});

test('a failed close retains the settled turn until disposal discharges cleanup', async (t) => {
  const { adapter, approve, peer, instance } = await controls(t, { limits: {
    requestTimeoutMs: 500, terminationGracePeriodMs: 5, terminationKillWaitMs: 5,
  } });
  const { launch, input } = await approve();
  const session = await adapter.createSession(input);
  await submit(session);
  const restore = peer.processes.find((entry) => entry.purpose === 'session')!.scripted.ignoreShutdown();
  try {
    await assert.rejects(async () => session.close({ reason: 'other' }), { reasonCode: 'codex_app_server_shutdown_timeout' });
    assert.equal(launch.receipt().cleanup, 'owed');
    assert.equal(launch.receipt().terminal, 'completed');
  } finally {
    restore();
    await instance.dispose();
  }
  assert.equal(peer.writes('turn/start').length, 1);
  assert.equal(parseCodexControlReceipt(launch.receipt()).cleanup, 'confirmed');
  peer.assertClosed();
});

test('a changed source at thread creation fails the post-open read even when the menu is identical', async (t) => {
  let changed = false;
  const { approve, adapter, peer } = await controls(t, {
    reads: { 'config/read': () => configuration({ revision: changed ? 'b' : 'a' }) },
    beforeOpening() { changed = true; return []; },
  });
  const { input } = await approve();
  await assert.rejects(async () => adapter.createSession(input));
  assert.equal(peer.writes('thread/start').length, 1);
  assert.equal(peer.writes('turn/start').length, 0);
});
