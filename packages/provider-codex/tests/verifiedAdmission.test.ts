// ------------------------------------------------------------------------------------------------
//                verifiedAdmission.test.ts - Public verified driver admission at the executing Codex process
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentProviderHistoryAnchor, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';

import { report } from './support/selectionTurn.js';
import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { readEventsUntil, readProviderOutputs, waitUntil } from './support/providerExecutionReader.js';
import { sentRequests } from './support/seamsInstance.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './support/turnPlanCodex.js';
import { verificationAccount, verificationModels } from './support/verificationPeer.js';
import { admissionHost, approvedSession, assertUnsent, submit, task } from './support/verifiedSession.js';

for (const key of [false, true]) {
  test(`a different native home on the ${key ? 'key' : 'ChatGPT'} session prevents login and work`, async (t) => {
    const run = await admissionHost(t, { key, reads: {
      initialize: ({ purpose }) => purpose === 'session' ? { result: { codexHome: process.env.CODEX_HOME! } } : undefined,
    } });
    const { input } = await run.approve();
    await assert.rejects(async () => run.adapter.createSession(input));
    assert.deepEqual(sentRequests(run.process()).map(([method]) => method), ['initialize']);
    run.peer.assertClosed();
  });

  test(`matching ${key ? 'key' : 'ChatGPT'} approval checks both pages and the account on the task process`, async (t) => {
    const { session, process, peer } = await approvedSession(t, { key });
    const child = process();
    const before = sentRequests(child).length;
    let starts = 0;
    const outputs = await submit(session, { onProviderExecutionStarted: () => { starts++; } });
    assert.equal(starts, 1);
    assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [output.event.payload.outcome] : []), ['completed']);
    assert.doesNotMatch(JSON.stringify(outputs), /private-revision|user-one|workspace-one|sk-synthetic/u);
    const methods = sentRequests(child).slice(before).map(([method]) => method);
    assert.deepEqual(methods.filter((method) => ['account/read', 'model/list', 'turn/start'].includes(method)),
      ['account/read', 'model/list', 'model/list', 'account/read', 'turn/start']);
    for (const check of ['modelProvider/list', 'config/read', 'permissionProfile/list']) {
      assert.ok(methods.includes(check) && methods.indexOf(check) < methods.indexOf('turn/start'));
    }
    await session.close({ reason: 'other' });
    assert.deepEqual(peer.writes('turn/start').map(({ params }) => [params?.model, params?.effort, params?.threadId]),
      [['gpt-5.6-luna', 'low', session.binding.conversationId]]);
    peer.assertClosed();
  });
}

for (const reason of ['absent', 'expired', 'nonfinite', 'copied', 'foreign', 'wrong pair'] as const) {
  test(`verified admission rejects ${reason} approval before creating a thread`, async (t) => {
    const { approve, approvals, adapter, peer } = await admissionHost(t);
    const { input, approval } = await approve();
    switch (reason) {
      case 'absent': approvals.clear(); break;
      case 'expired': approval.expiresAtMs = Date.now() - 1; break;
      case 'nonfinite': approval.expiresAtMs = Infinity; break;
      case 'copied': approval.binding = { ...approval.binding }; break;
      case 'foreign': {
        const other = await admissionHost(t);
        approval.binding = (await other.approve()).approval.binding;
        break;
      }
      case 'wrong pair': approval.model = 'gpt-6-sol'; break;
    }
    await assert.rejects(async () => adapter.createSession(input));
    assert.equal(peer.writes('thread/start').length, 0);
    assert.equal(peer.writes('turn/start').length, 0);
  });
}

for (const [model, reasoningEffort] of [['codex-default', 'low'], ['gpt-5.6-luna', 'ultra']] as const) {
  test(`matching host and session choices cannot authorize the unoffered pair ${model} / ${reasoningEffort}`, async (t) => {
    const { approve, adapter, peer } = await admissionHost(t);
    const { input } = await approve('unoffered', { model, reasoningEffort });
    await assert.rejects(async () => adapter.createSession(input));
    assert.equal(peer.writes('thread/start').length, 0);
  });
}

test('a binding issued for one directory cannot be used under another even when the host returns it', async (t) => {
  const run = await admissionHost(t);
  const { input, approval } = await run.approve();
  const other = await admissionHost(t);
  const discovered = await run.controller.discover({ instanceId: run.instanceId, workingDirectory: other.workingDirectory });
  assert.equal(discovered.kind, 'verified');
  run.approvals.set(input.sessionId, { ...approval, binding: discovered.binding });
  await assert.rejects(async () => run.adapter.createSession(input));
  assert.equal(run.peer.writes('thread/start').length, 0);
});

test('another instance in the same verified factory cannot redeem a foreign binding', async (t) => {
  const run = await admissionHost(t);
  const { input, approval } = await run.approve();
  const instanceId = parseAgentInstanceId('other');
  const other = await run.controller.driver.materialize({ ...run.definition, instanceId });
  try {
    const foreign = await run.controller.discover({ instanceId, workingDirectory: run.workingDirectory });
    assert.equal(foreign.kind, 'verified');
    run.approvals.set(input.sessionId, { ...approval, binding: foreign.binding });
    await assert.rejects(async () => run.adapter.createSession(input));
    assert.equal(run.peer.writes('thread/start').length, 0);
  } finally {
    await other.dispose();
  }
});

test('the binding belongs to one session even after close and cannot authorize a durable resume', async (t) => {
  const { adapter, session, input, approval, approvals, approve, peer } = await approvedSession(t);
  const other = { ...input, sessionId: parseAgentSessionId('session-two') };
  approvals.set(other.sessionId, approval);
  await assert.rejects(async () => adapter.createSession(other));
  await session.close({ reason: 'other' });
  const { resumption } = adapter;
  assert.equal(resumption.kind, 'supported');
  await assert.rejects(async () => resumption.resumeSession({ ...input, binding: session.binding }));
  assert.equal(peer.writes('thread/resume').length, 0);
  const fresh = await approve('session-three');
  const resumed = await resumption.resumeSession({ ...fresh.input, binding: session.binding });
  await submit(resumed);
  await resumed.close({ reason: 'other' });
  assert.equal(peer.writes('thread/start').length, 1);
  assert.equal(peer.writes('thread/resume').length, 1);
  assert.equal(peer.writes('turn/start').length, 1);
});

test('an unapproved branch cannot read source history and a freshly approved fork owns its own turn', async (t) => {
  const { adapter, session, input, approval, approvals, approve, peer } = await approvedSession(t);
  await submit(session);
  await session.close({ reason: 'other' });
  const { branching } = adapter;
  assert.equal(branching.kind, 'through_turn');
  const source = {
    sessionId: input.sessionId, binding: session.binding,
    throughTurn: { turnId: task.turnId, historyAnchor: parseAgentProviderHistoryAnchor('native-1') },
  };
  const sessionId = parseAgentSessionId('target');
  approvals.set(sessionId, approval);
  const reads = peer.writes('thread/read').length;
  await assert.rejects(async () => branching.branchSession({ ...input, sessionId, source }));
  assert.equal(peer.writes('thread/read').length, reads);
  assert.equal(peer.writes('thread/fork').length, 0);
  const fresh = await approve('target');
  const child = await branching.branchSession({ ...fresh.input, source });
  await submit(child);
  await child.close({ reason: 'other' });
  assert.notEqual(child.binding.conversationId, session.binding.conversationId);
  assert.deepEqual(peer.writes('turn/start').map(({ params }) => params?.threadId),
    [session.binding.conversationId, child.binding.conversationId]);
});

test('a session home outside discovery is released without opening the thread', async (t) => {
  let releases = 0;
  const run = await admissionHost(t, { options: {
    sessionHome: async ({ workingDirectory }) => ({ path: workingDirectory, release: async () => { releases++; } }),
  } });
  const { input } = await run.approve();
  await assert.rejects(async () => run.adapter.createSession(input));
  await run.instance.dispose();
  assert.equal(releases, 1);
  assert.equal(run.peer.writes('thread/start').length, 0);
});

for (const [field, value] of [['modelProvider', 'custom'], ['cwd', '/another/directory']] as const) {
  test(`a mismatched opening ${field} cannot publish a session binding`, async (t) => {
    const { approve, adapter, peer } = await admissionHost(t, { opening: { [field]: value } });
    const { input } = await approve();
    let published = 0;
    await assert.rejects(async () => adapter.createSession({ ...input, onBindingCreated: () => { published++; } }));
    assert.equal(published, 0);
    assert.equal(peer.writes('thread/start').length, 1);
    assert.equal(peer.writes('turn/start').length, 0);
  });
}

for (const scenario of ['directory', 'active', 'child']) {
  test(`thread/started checks only the bound native thread (${scenario})`, async (t) => {
    const run = await approvedSession(t);
    const threadId = run.session.binding.conversationId;
    run.process().push({ method: 'thread/started', params: { thread: {
      id: scenario === 'child' ? 'child' : threadId,
      cwd: scenario === 'active' ? run.workingDirectory : '/another/project',
      status: { type: scenario === 'directory' ? 'idle' : 'active' },
    } } });
    if (scenario === 'child') await submit(run.session);
    else await assertUnsent(run);
    if (scenario === 'active') {
      run.process().push(turnCompleted(threadId, 'unrelated'));
      await assertUnsent(run);
      run.process().push({ method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } });
      await submit(run.session);
    }
  });
}

for (const event of ['started', 'unnamed', 'provider', 'child']) {
  test(`opening replies cannot erase a prior thread notification (${event})`, async (t) => {
    const run = await approvedSession(t, { resumedThread: { status: { type: 'idle' }, turns: [] }, beforeOpening: (method, threadId) => {
      if (method !== 'thread/resume') return [];
      if (event === 'unnamed') return [{ method: 'thread/status/changed', params: { threadId, status: { type: 'active' } } }];
      if (event === 'started') return [{ method: 'thread/started', params: { thread: {
        id: threadId, status: { type: 'active' }, turns: [{ id: 'external', status: 'inProgress', items: [] }],
      } } }];
      return [{ method: 'thread/settings/updated', params: {
        threadId: event === 'child' ? 'child' : threadId, threadSettings: { modelProvider: 'other' },
      } }];
    } });
    await applySelection(run.session, 'sandbox_mode', 'read-only');
    if (event === 'child') await submit(run.session);
    else await assertUnsent(run);
  });
}

test('a failed replacement cannot forget activity received before a refused resume', async (t) => {
  const run = await approvedSession(t, { reads: {
    'thread/resume': ({ index, params }) => {
      if (index !== 1) return undefined;
      run.process(index).push(turnStarted(String(params.threadId), 'external'));
      return { error: { code: -32600, message: 'Resume refused' } };
    },
  } });
  await applySelection(run.session, 'sandbox_mode', 'read-only');
  await assertUnsent(run);
  await assertUnsent(run);
  assert.equal(run.peer.writes('thread/resume').length, 1);
});

test('a delayed terminal cannot settle new unnamed activity after an idle interval', async (t) => {
  const run = await approvedSession(t);
  const threadId = run.session.binding.conversationId;
  const status = (type: string) => run.process().push({ method: 'thread/status/changed', params: { threadId, status: { type } } });
  run.process().push(turnStarted(threadId, 'earlier'));
  status('idle');
  status('active');
  run.process().push(turnCompleted(threadId, 'earlier'));
  await assertUnsent(run);
  status('idle');
  await submit(run.session);
});

for (const activity of ['named', 'unnamed', 'settled']) {
  test(`replacement respects outstanding native activity (${activity})`, async (t) => {
    const run = await approvedSession(t);
    const threadId = run.session.binding.conversationId;
    if (activity === 'unnamed') run.process().push({ method: 'thread/status/changed', params: {
      threadId, status: { type: 'active', activeFlags: [] },
    } });
    else run.process().push(turnStarted(threadId, 'external'));
    if (activity === 'settled') run.process().push(turnCompleted(threadId, 'external'));
    await applySelection(run.session, 'sandbox_mode', 'read-only');
    if (activity === 'settled') await submit(run.session);
    else await assertUnsent(run);
    assert.equal(run.peer.writes('thread/resume').length, activity === 'settled' ? 1 : 0);
  });
}

test('a resumed in-progress turn requires its own matching terminal', async (t) => {
  const run = await approvedSession(t, { resumedThread: {
    status: { type: 'active' }, turns: [{ id: 'old', status: 'inProgress', items: [] }],
  } });
  const { binding } = run.session;
  await run.session.close({ reason: 'other' });
  const { resumption } = run.adapter;
  assert.equal(resumption.kind, 'supported');
  const session = await resumption.resumeSession({ ...(await run.approve('fresh')).input, binding });
  run.process(1).push(turnCompleted(binding.conversationId, 'older'));
  await assertUnsent({ session, peer: run.peer });
  run.process(1).push(turnCompleted(binding.conversationId, 'old'));
  await submit(session);
  assert.equal(run.peer.writes('turn/start').length, 1);
  await session.close({ reason: 'other' });
});

for (const timing of ['between turns', 'in the start callback']) {
  test(`a thread provider change ${timing} revokes verification before native dispatch`, async (t) => {
    const run = await approvedSession(t);
    const change = () => run.process().push({ method: 'thread/settings/updated', params: {
      threadId: run.session.binding.conversationId, threadSettings: { modelProvider: 'custom' },
    } });
    if (timing === 'between turns') change();
    else await assert.rejects(submit(run.session, { onProviderExecutionStarted: change }), ProviderTurnNotStartedError);
    await assertUnsent(run);
    assert.equal(run.peer.writes('turn/start').length, 0);
  });
}

for (const [name, account] of [
  ['user', verificationAccount('user-two', 'workspace-one')],
  ['workspace', verificationAccount('user-one', 'workspace-two')],
  ['route', { requiresOpenaiAuth: true, account: { type: 'apiKey' } }],
] as const) {
  test(`a changed ${name} on the task process refuses the turn despite matching readiness`, async (t) => {
    let changed = false;
    const run = await approvedSession(t, { reads: {
      'account/read': ({ purpose }) => ({ result: changed && purpose === 'session'
        ? account : verificationAccount('user-one', 'workspace-one') }),
    } });
    changed = true;
    await assertUnsent(run);
    await run.session.close({ reason: 'other' });
  });
}

test('a stale second model page refuses the task even when the selected pair remains offered', async (t) => {
  let changed = false;
  const run = await approvedSession(t, { reads: {
    'model/list': (call) => changed && call.purpose === 'session' && call.params.cursor === 'next'
      ? { result: { data: CODEX_EFFECTIVE_CONFIGURATION.modelList.data.slice(1, -1), nextCursor: null } }
      : verificationModels(call),
  } });
  changed = true;
  await assertUnsent(run);
  await run.session.close({ reason: 'other' });
});

for (const [field, value] of [['model', 'gpt-6-sol'], ['reasoning_effort', 'high'], ['model', 'codex-default']] as const) {
  test(`switching ${field} to ${value} cannot borrow approval for the original pair`, async (t) => {
    const run = await approvedSession(t);
    await applySelection(run.session, field, value);
    await assertUnsent(run);
    await run.session.close({ reason: 'other' });
    assert.equal(run.peer.writes('thread/settings/update').length, 0);
  });
}

for (const change of ['key revision', 'withdrawn approval', 'expired approval', 'host exception'] as const) {
  test(`the final host check fails closed on ${change}`, async (t) => {
    let reject = false;
    const run = await approvedSession(t, {
      key: change === 'key revision',
      options: change === 'host exception' ? {
        readAuthority() {
          if (reject) throw new Error('private host error');
          return 'private-revision';
        },
      } : {},
    });
    switch (change) {
      case 'key revision': run.host.authority = 'rotated'; break;
      case 'withdrawn approval': run.approvals.clear(); break;
      case 'expired approval': run.approval.expiresAtMs = 0; break;
      case 'host exception': reject = true; break;
    }
    await assertUnsent(run);
    await run.session.close({ reason: 'other' });
  });
}

for (const effort of ['low', 'medium']) {
  test(`the plan preset must use the approved effort when Codex proposes ${effort}`, async (t) => {
    const run = await approvedSession(t, { reads: {
      'collaborationMode/list': () => ({ result: { data: [{ ...PLAN_PRESET, reasoning_effort: effort }, DEFAULT_PRESET] } }),
    } });
    let starts = 0;
    const result = submit(run.session, { interactionMode: 'plan', onProviderExecutionStarted: () => { starts++; } });
    if (effort === 'low') await result;
    else await assert.rejects(result, ProviderTurnNotStartedError);
    await run.session.close({ reason: 'other' });
    assert.equal(starts, effort === 'low' ? 1 : 0);
    assert.equal(run.peer.writes('turn/start').length, starts);
  });
}

test('an eligible profile withdrawn before dispatch invalidates the approved menu', async (t) => {
  let allowed = true;
  const run = await approvedSession(t, { reads: {
    'permissionProfile/list': () => ({ result: { data: [{ id: 'qa-profile', allowed }], nextCursor: null } }),
  } });
  await applySelection(run.session, 'permission_profile', 'qa-profile');
  allowed = false;
  await assertUnsent(run);
  await run.session.close({ reason: 'other' });
});

test('disposal retries a failed release of a refused home without launching the session', async (t) => {
  let attempts = 0;
  const run = await admissionHost(t, { options: {
    sessionHome: async ({ workingDirectory }) => ({ path: workingDirectory, async release() {
      if (++attempts === 1) throw new Error('release failed');
    } }),
  } });
  const { input } = await run.approve();
  await assert.rejects(async () => run.adapter.createSession(input));
  assert.equal(attempts, 1);
  await run.instance.dispose();
  assert.equal(attempts, 2);
  assert.equal(run.peer.writes('thread/start').length, 0);
});

for (const [field, value] of [['model', 'gpt-6-sol'], ['effort', 'medium'], ['modelProvider', 'other'],
  ['observation', 'missing'], ['observation', 'rerouted'], ['effort', 'low'],
  ['status', 'notLoaded'], ['status', 'idle'], ['status', 'systemError']] as const) {
  test(`verified steering checks the active turn with ${field} set to ${value}`, async (t) => {
    const terminal = Promise.withResolvers<void>();
    t.after(() => terminal.resolve());
    const matching = value === 'low';
    const run = await approvedSession(t, {
      reads: { 'thread/read': () => ({ error: { code: -32601, message: 'No active metadata' } }) },
      turn: ({ threadId, turnId }) => ({
        terminalAfter: terminal.promise,
        beforeReceipt: value === 'missing' ? [] : [{ method: 'thread/settings/updated', params: {
          threadId, threadSettings: { model: 'gpt-5.6-luna', effort: 'low', modelProvider: 'openai', ...(field !== 'observation' && field !== 'status' && { [field]: value }) },
        } }],
        afterReceipt: value !== 'rerouted' ? [] : [{ method: 'model/rerouted', params: {
          threadId, turnId, fromModel: 'gpt-5.6-luna', toModel: 'gpt-6-sol', reason: 'capacity',
        } }],
      }),
    });
    const { outputs } = run.session.startTurn(task);
    await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the active turn');
    if (field === 'status') run.process().push({ method: 'thread/status/changed', params: {
      threadId: run.session.binding.conversationId, status: { type: value },
    } });
    assert.equal(run.session.steering.kind, 'supported');
    const result = await run.session.steering.steerTurn({ turnId: task.turnId, parts: task.parts });
    terminal.resolve();
    const rest = await Array.fromAsync(readProviderOutputs(outputs));
    assert.equal(result.status, matching ? 'delivered' : 'rejected');
    assert.equal(run.peer.writes('turn/steer').length, matching ? 1 : 0);
    const selection = report(rest);
    if (value === 'missing') return assert.equal(selection.kind, 'unavailable');
    assert.equal(selection.kind, 'reported');
    if (field === 'observation') assert.equal(selection.reroutes.length, 1);
    else if (field !== 'status') assert.equal(selection.observed[field === 'effort' ? 'reasoningEffort' : field], value);
  });
}

for (const snapshot of ['changed', 'competing', 'only', 'matching']) {
  test(`a thread snapshot can disprove but cannot establish steering evidence (${snapshot})`, async (t) => {
    const terminal = Promise.withResolvers<void>();
    t.after(() => terminal.resolve());
    const pair = { model: 'gpt-5.6-luna', modelProvider: 'openai' };
    const run = await approvedSession(t, {
      reads: { 'thread/read': () => ({ error: { code: -32601, message: 'No active metadata' } }) },
      turn: ({ threadId, turnId }) => ({
        terminalAfter: terminal.promise,
        beforeReceipt: snapshot === 'only' ? [] : [{ method: 'thread/settings/updated', params: {
          threadId, threadSettings: { ...pair, effort: 'low' },
        } }],
        afterReceipt: [{ method: 'thread/started', params: { thread: {
          id: threadId, ...pair, status: { type: 'active' }, reasoningEffort: snapshot === 'changed' ? 'high' : 'low',
          turns: snapshot === 'competing' ? [{ id: `${turnId}-other`, status: 'inProgress', items: [] }] : [],
        } } }],
      }),
    });
    const { outputs } = run.session.startTurn(task);
    await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the active turn');
    assert.equal(run.session.steering.kind, 'supported');
    const result = await run.session.steering.steerTurn({ turnId: task.turnId, parts: task.parts });
    terminal.resolve();
    const selection = report(await Array.fromAsync(readProviderOutputs(outputs)));
    assert.equal(result.status, snapshot === 'matching' ? 'delivered' : 'rejected');
    assert.equal(run.peer.writes('turn/steer').length, snapshot === 'matching' ? 1 : 0);
    assert.equal(selection.kind, snapshot === 'matching' ? 'reported' : snapshot === 'changed' ? 'conflict' : 'unavailable');
  });
}

for (const source of ['settings_update', 'active_thread_read'] as const) {
  test(`a different active directory in ${source} blocks verified steering without exposing that directory`, async (t) => {
    const terminal = Promise.withResolvers<void>();
    t.after(() => terminal.resolve());
    const native = { cwd: '/another/private/directory', model: 'gpt-5.6-luna', modelProvider: 'openai' };
    const run = await approvedSession(t, {
      reads: { 'thread/read': ({ params }) => ({ result: { thread: {
        ...native, id: params.threadId!, status: { type: 'active' }, reasoningEffort: 'low',
      } } }) },
      turn: ({ threadId }) => ({
        terminalAfter: terminal.promise,
        beforeReceipt: source === 'active_thread_read' ? [] : [{ method: 'thread/settings/updated', params: {
          threadId, threadSettings: { ...native, effort: 'low' },
        } }],
      }),
    });
    const { outputs } = run.session.startTurn(task);
    await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the active turn');
    if (source === 'active_thread_read') await waitUntil(() => run.peer.receipts('thread/read').length > 0, 'active metadata');
    assert.equal(run.session.steering.kind, 'supported');
    const result = await run.session.steering.steerTurn({ turnId: task.turnId, parts: task.parts });
    terminal.resolve();
    const rest = await Array.fromAsync(readProviderOutputs(outputs));
    assert.equal(result.status, 'rejected');
    assert.equal(run.peer.writes('turn/steer').length, 0);
    assert.ok(!JSON.stringify({ result, rest }).includes(native.cwd));
    const selection = report(rest);
    assert.equal(selection.kind, 'reported');
    assert.equal(selection.source, source);
    assert.equal(selection.admission, 'invalidated');
  });
}
