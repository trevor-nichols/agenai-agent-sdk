// ------------------------------------------------------------------------------------------------
//                verifiedAdmissionRaces.test.ts - Native reads, host revocation and uncertain dispatch
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentApprovalOptionId, parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { isAgentProviderSessionUsable, validateAgentProviderAdapter, type AgentRequestResolutionResult } from '@agen-ai/agent-runtime';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';

import { CODEX_EFFECTIVE_CONFIGURATION } from '../src/testing/index.js';
import type { CodexJsonObject } from '../src/node/protocol.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { providerOutputIterator, readEventsUntil, readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { sentRequests } from './support/seamsInstance.js';
import { turnCompleted } from './support/subagentTurn.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './support/turnPlanCodex.js';
import { verificationAccount, verificationModels } from './support/verificationPeer.js';
import { admissionHost, approvedSession, assertUnsent, submit, task } from './support/verifiedSession.js';

function hold(t: TestContext) {
  const latch = Promise.withResolvers<void>();
  t.after(() => latch.resolve());
  return latch;
}

test('concurrent sessions retain opposite approvals when their discoveries finish out of order', async (t) => {
  const first = hold(t);
  const run = await admissionHost(t, { reads: {
    'model/list': (call) => call.purpose === 'probe' && call.index === 0 && call.params.cursor === 'next'
      ? { ...verificationModels(call)!, after: first.promise } : verificationModels(call),
  } });
  const pending = run.approve('allowed');
  await waitUntil(() => run.peer.writes('model/list').length === 2, 'the held discovery');
  const denied = await settleWithin(run.approve('denied'), 'an independent discovery');
  first.resolve();
  const allowed = await pending;
  const [left, right] = await Promise.all([allowed, denied].map(({ input }) => run.adapter.createSession(input)));
  run.approvals.delete(denied.input.sessionId);
  await Promise.all([assert.rejects(submit(right), ProviderTurnNotStartedError), submit(left)]);
  await Promise.all([left.close({ reason: 'other' }), right.close({ reason: 'other' })]);
  assert.deepEqual(run.peer.writes('turn/start').map(({ params }) => params?.threadId), [left.binding.conversationId]);
});

test('abort during the opening retires the claimed approval and releases the blocked connection', async (t) => {
  const page = hold(t);
  const run = await admissionHost(t, { reads: {
    'model/list': (call) => call.purpose === 'session' ? { ...verificationModels(call)!, after: page.promise } : verificationModels(call),
  } });
  const { input } = await run.approve();
  const cancel = new AbortController();
  const opening = Promise.resolve(run.adapter.createSession({ ...input, signal: cancel.signal }));
  await waitUntil(() => run.peer.processes.some(({ purpose, scripted }) => purpose === 'session'
    && scripted.sentMessages.some((frame) => 'method' in frame && frame.method === 'model/list')), 'the opening menu');
  cancel.abort();
  await assert.rejects(settleWithin(opening, 'the canceled open'), { name: 'AbortError' });
  page.resolve();
  await assert.rejects(async () => run.adapter.createSession(input));
  assert.equal(run.peer.writes('thread/start').length, 0);
  await run.instance.dispose();
  run.peer.assertClosed();
});

for (const change of ['caller abort', 'account notification', 'revoked authority'] as const) {
  test(`${change} while the second page is in flight prevents the observer and task write`, async (t) => {
    const page = hold(t);
    let paused = false;
    let checking = false;
    const run = await approvedSession(t, { reads: {
      'model/list': (call) => {
        if (!checking || call.purpose !== 'session' || call.params.cursor !== 'next') return verificationModels(call);
        paused = true;
        return { ...verificationModels(call)!, after: page.promise };
      },
    } });
    checking = true;
    const cancel = new AbortController();
    let starts = 0;
    const refused = assert.rejects(submit(run.session, {
      signal: cancel.signal, onProviderExecutionStarted: () => { starts++; },
    }), (error: unknown) => {
      assert.ok(error instanceof ProviderTurnNotStartedError);
      assert.equal(error.outcome, change === 'caller abort' ? 'canceled' : 'failed');
      return true;
    });
    await waitUntil(() => paused, 'the preflight model page');
    if (change === 'caller abort') {
      cancel.abort();
      await settleWithin(refused, 'cancellation before the reply');
    } else if (change === 'revoked authority') {
      run.host.authority = null;
    } else {
      run.process().push({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus' } });
    }
    page.resolve();
    await refused;
    await run.session.close({ reason: 'other' });
    assert.equal(starts, 0);
    assert.equal(run.peer.writes('turn/start').length, 0);
    assert.equal(run.peer.writes('thread/settings/update').length, 0);
  });
}

for (const change of ['authority', 'approval', 'environment'] as const) {
  test(`the execution observer can revoke ${change} before native admission`, async (t) => {
    let environment = 'initial';
    const run = await approvedSession(t, { options: { environmentAuthority: () => environment } });
    let starts = 0;
    await assert.rejects(submit(run.session, { onProviderExecutionStarted() {
      starts++;
      if (change === 'authority') run.host.authority = null;
      else if (change === 'environment') environment = 'changed';
      else run.approvals.clear();
    } }), ProviderTurnNotStartedError);
    assert.equal(starts, 1);
    await run.session.close({ reason: 'other' });
    assert.equal(run.peer.writes('turn/start').length, 0);
    assert.equal(run.peer.writes('thread/settings/update').length, 0);
  });
}

for (const changed of [false, true]) {
  test(`a replacement process ${changed ? 'refuses a new account before resume' : 'can resume the same approved thread'}`, async (t) => {
    const run = await approvedSession(t, { reads: {
      'account/read': ({ purpose, index }) => ({ result:
        verificationAccount('user-one', changed && purpose === 'session' && index > 0 ? 'workspace-two' : 'workspace-one') }),
    } });
    await applySelection(run.session, 'sandbox_mode', 'read-only');
    if (changed) await assert.rejects(submit(run.session));
    else await submit(run.session);
    await run.session.close({ reason: 'other' });
    assert.ok(run.process(1).killed());
    assert.deepEqual(run.peer.writes('thread/resume').map(({ params }) => params?.threadId),
      changed ? [] : [run.session.binding.conversationId]);
    assert.equal(run.peer.writes('turn/start').length, changed ? 0 : 1);
  });
}

for (const outcome of ['only interrupt receipt', 'process loss', 'other thread terminal', 'matching terminal']) {
  test(`verified replacement after reader departure with ${outcome}`, async (t) => {
    const settled = outcome === 'matching terminal';
    const pending = hold(t);
    const run = await approvedSession(t, {
      reads: { 'turn/interrupt': () => ({ result: {} }) },
      turn: ({ index, turnId }) => index === 0 ? {
        terminalAfter: pending.promise, status: 'interrupted',
        afterReceipt: outcome === 'other thread terminal' ? [turnCompleted('other', turnId)] : [],
      } : {},
    });
    const { session, peer } = run;
    const { outputs } = session.startTurn(task);
    await readEventsUntil(outputs, event => event.type === 'turn.started', 'the admitted native turn');
    await providerOutputIterator(outputs).return?.();
    await waitUntil(() => peer.receipts('turn/interrupt').length === 1, 'the interrupt receipt');
    if (outcome === 'process loss') run.process().exit(1);
    if (settled) {
      pending.resolve();
      await waitUntil(() => peer.processes.some(child => child.received.some(
        frame => 'method' in frame && frame.method === 'turn/completed')), 'the interrupted terminal');
    }
    await applySelection(session, 'sandbox_mode', 'read-only');
    if (settled) await submit(session, { turnId: parseAgentTurnId('after-completion') });
    else await assertUnsent(run);
    await session.close({ reason: 'other' });
    assert.equal(peer.writes('turn/start').length, settled ? 2 : 1);
    assert.equal(peer.writes('thread/resume').length, settled ? 1 : 0);
  });
}

test('post-send revocation blocks steer but still allows the original turn to be interrupted', async (t) => {
  const terminal = hold(t);
  const { session, peer, host } = await approvedSession(t, { turn: () => ({ terminalAfter: terminal.promise }) });
  const { outputs } = session.startTurn(task);
  await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the admitted task');
  host.authority = null;
  assert.equal(session.steering.kind, 'supported');
  const steering = await session.steering.steerTurn({ turnId: task.turnId, parts: task.parts });
  assert.equal(steering.status, 'rejected');
  assert.equal(session.interruption.kind, 'supported');
  const ending = Array.fromAsync(readProviderOutputs(outputs));
  await session.interruption.interruptTurn({ turnId: task.turnId, reason: 'user_requested' });
  const results = await settleWithin(ending, 'the native interrupt');
  assert.ok(results.some((output) => output.kind === 'event' && output.event.type === 'turn.completed'));
  await session.close({ reason: 'other' });
  assert.equal(peer.writes('turn/steer').length, 0);
  assert.equal(peer.writes('turn/interrupt').length, 1);
  assert.equal(peer.writes('turn/start').length, 1);
});

function assertGrantRefused(result: AgentRequestResolutionResult) {
  assert.equal(result.status, 'rejected');
  assert.equal(result.requestState, 'pending');
  assert.equal(result.error.code, 'codex_verification_refused');
}

for (const reason of ['approval', 'environment', 'directory after plan'] as const) {
  test(`a change in ${reason} still permits a pending native decline but blocks acceptance`, async (t) => {
    let environment = 'initial';
    const terminal = hold(t);
    const run = await admissionHost(t, {
      options: { environmentAuthority: () => environment },
      reads: { 'collaborationMode/list': () => ({ result: { data: [
        { ...PLAN_PRESET, reasoning_effort: 'low' }, DEFAULT_PRESET,
      ] } }) },
      turn: ({ threadId, turnId, count }) => reason === 'directory after plan' && count === 1 ? {} : ({
        terminalAfter: terminal.promise,
        afterReceipt: [{ id: 'pending', method: 'item/commandExecution/requestApproval', params: {
          threadId, turnId, itemId: 'command', command: 'pnpm test', availableDecisions: ['accept', 'decline'],
        } }],
      }),
    });
    const adapter = validateAgentProviderAdapter(run.instance.capabilities, run.adapter);
    const session = await adapter.createSession((await run.approve()).input);
    if (reason === 'directory after plan') {
      await submit(session, { turnId: parseAgentTurnId('plan'), interactionMode: 'plan' });
      assert.equal(run.peer.writes('thread/settings/update').length, 1);
    }
    const turn = session.startTurn(task);
    const read = () => settleWithin(Array.fromAsync(readProviderOutputs(turn.outputs)), 'the next turn boundary');
    const events = await read();
    const opened = events.find((output) => output.kind === 'event' && output.event.type === 'request.opened');
    assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
    if (reason === 'environment') environment = 'changed';
    else if (reason === 'directory after plan') run.process().push({ method: 'thread/settings/updated', params: {
      threadId: session.binding.conversationId, threadSettings: { cwd: '/another/private/directory' },
    } });
    else run.approvals.clear();
    const requestId = opened.event.payload.request.requestId;
    assertGrantRefused(await turn.resolveRequest({ resolution: {
      requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId('accept'),
    } }));
    assert.ok(isAgentProviderSessionUsable(session));
    const answer = await turn.resolveRequest({ resolution: {
      requestKind: 'approval', requestId: opened.event.payload.request.requestId,
      disposition: 'selected', optionId: parseAgentApprovalOptionId('decline'),
    } });
    assert.equal(answer.status, 'delivered');
    assert.deepEqual(run.process().sentMessages.at(-1), { id: 'pending', result: { decision: 'decline' } });
    terminal.resolve();
    assert.ok((await read()).some((output) => output.kind === 'event' && output.event.type === 'turn.completed'));
    await session.close({ reason: 'other' });
    assert.equal(run.peer.writes('turn/start').length, reason === 'directory after plan' ? 2 : 1);
  });
}

for (const method of ['account/updated', 'modelProvider/authRecoveryCompleted']) {
  test(`${method} before the start receipt invalidates the next task even after success`, async (t) => {
    const run = await approvedSession(t, { turn: ({ threadId, turnId }) => {
      const params: CodexJsonObject = method === 'account/updated'
        ? { authMode: 'chatgpt', planType: 'plus' }
        : { threadId, turnId, provider: 'openai', message: 'Signed in again.' };
      return { beforeReceipt: [{ method, params }] };
    } });
    const outputs = await submit(run.session);
    assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'turn.completed'
      && output.event.payload.outcome === 'completed'));
    await assertUnsent(run);
    await run.session.close({ reason: 'other' });
    assert.equal(run.peer.writes('turn/start').length, 1);
  });
}

for (const choice of [
  'revoked', 'high', 'low', 'active', 'notLoaded', 'systemError', 'omitted', 'drift', 'child', 'unchanged', 'nested', 'callback',
]) {
  test(`verified compaction checks the approved thread through dispatch (${choice})`, async (t) => {
    const run = await approvedSession(t, { reads: {
      'thread/read': ({ params }) => {
        const model = 'gpt-5.6-luna';
        const threadId = params.threadId!;
        const update: CodexJsonObject = choice === 'nested'
          ? { collaborationMode: { settings: { model, reasoning_effort: 'high' } } }
          : { model, effort: choice === 'unchanged' ? 'low' : 'high' };
        if (['drift', 'child', 'unchanged', 'nested'].includes(choice)) queueMicrotask(() => run.process().push({
          method: 'thread/settings/updated', params: { threadId: choice === 'child' ? 'child' : threadId, threadSettings: update },
        }));
        return { result: { thread: {
          id: threadId, cwd: run.workingDirectory, modelProvider: 'openai', model, reasoningEffort: choice === 'high' ? 'high' : 'low',
          ...(choice !== 'omitted' && { status: { type: ['active', 'notLoaded', 'systemError'].includes(choice) ? choice : 'idle' } }),
        } } };
      },
    } });
    const allowed = ['low', 'child', 'unchanged'].includes(choice);
    if (choice === 'revoked') run.approvals.clear();
    const { operations } = run.session;
    assert.equal(operations.kind, 'supported');
    const invocation = operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId('compact-context'),
        expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact'),
      onProviderExecutionStarted() {
        if (choice === 'callback') run.process().push({ method: 'thread/status/changed', params: {
          threadId: run.session.binding.conversationId, status: { type: 'notLoaded' },
        } });
      },
    });
    if (allowed) assert.equal((await invocation).status, 'completed');
    else await assert.rejects(Promise.resolve(invocation), /codex_verification_refused/u);
    if (choice === 'active') {
      await assertUnsent(run);
      run.process().push({ method: 'thread/status/changed', params: { threadId: run.session.binding.conversationId, status: { type: 'idle' } } });
      await submit(run.session);
    }
    await run.session.close({ reason: 'other' });
    assert.equal(run.peer.writes('thread/compact/start').length, allowed ? 1 : 0);
  });
}

for (const scenario of ['sequential', 'disposing', 'rotated']) {
  test(`verified cleanup restores the same thread (${scenario})`, async (t) => {
    const run = await approvedSession(t, { reads: {
      'thread/resume': ({ params }) => {
        const current = { cwd: run.workingDirectory, modelProvider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'low' };
        return { result: { ...current, thread: { ...current, id: params.threadId! } } };
      },
    } });
    await submit(run.session);
    run.process().exit(0);
    if (scenario === 'rotated') run.host.authority = 'changed';
    const close = run.session.close({ reason: 'other' });
    await Promise.all([close, scenario === 'sequential' ? undefined : run.instance.dispose()]);
    assert.equal(run.peer.writes('turn/start').length, 1);
    run.peer.assertClosed();
    if (scenario === 'rotated') {
      assert.equal(run.peer.writes('thread/resume').length, 0);
      assert.equal(run.peer.writes('thread/settings/update').length, 0);
      return;
    }
    const requests = sentRequests(run.process(1));
    assert.deepEqual(requests.filter(([method]) => method === 'model/list').map(([, params]) => params?.cursor), [undefined, 'next']);
    assert.deepEqual(run.peer.writes('thread/resume').map(({ params }) => params),
      [{ threadId: run.session.binding.conversationId, cwd: run.workingDirectory }]);
    assert.deepEqual(run.peer.writes('thread/settings/update').map(({ params }) => params?.model), ['gpt-6-luna']);
  });
}

test('losing the native start receipt fences the turn and prevents automatic replay on close', async (t) => {
  const receipt = hold(t);
  const run = await approvedSession(t, { turn: () => ({ receiptAfter: receipt.promise }) });
  const failed = assert.rejects(submit(run.session), (error: unknown) => !(error instanceof ProviderTurnNotStartedError));
  await waitUntil(() => run.peer.writes('turn/start').length === 1, 'the submitted task');
  run.process().exit(1);
  await failed;
  await assert.rejects(submit(run.session, { turnId: parseAgentTurnId('later') }));
  await run.session.close({ reason: 'other' });
  assert.equal(run.peer.receipts('turn/start').length, 0);
  assert.equal(run.peer.writes('turn/start').length, 1);
});

test('a failed stop stays owned until disposal retries it without submitting another task', async (t) => {
  const run = await approvedSession(t, { options: { limits: {
    requestTimeoutMs: 500, terminationGracePeriodMs: 5, terminationKillWaitMs: 5,
  } } });
  await submit(run.session);
  const child = run.process();
  const release = child.ignoreShutdown();
  try {
    await assert.rejects(async () => run.session.close({ reason: 'other' }), { reasonCode: 'codex_app_server_shutdown_timeout' });
    assert.equal(child.killed(), false);
  } finally {
    release();
    await run.instance.dispose();
  }
  run.peer.assertClosed();
  assert.equal(run.peer.writes('turn/start').length, 1);
});

test('an MCP persistence scope named cancel cannot pass as the native cancellation after revocation', async (t) => {
  const terminal = hold(t);
  const run = await approvedSession(t, { turn: ({ threadId, turnId }) => ({
    terminalAfter: terminal.promise,
    afterReceipt: [{ id: 'tool', method: 'mcpServer/elicitation/request', params: {
      threadId, turnId, serverName: 'tickets', mode: 'form', message: 'Allow tool?',
      requestedSchema: { type: 'object', properties: {} },
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'create_ticket', persist: ['cancel', 'decline'] },
    } }],
  }) });
  const turn = run.session.startTurn(task);
  const read = () => settleWithin(Array.fromAsync(readProviderOutputs(turn.outputs)), 'the next turn boundary');
  const opened = (await read()).find((output) => output.kind === 'event' && output.event.type === 'request.opened');
  assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
  const requestId = opened.event.payload.request.requestId;
  run.approvals.clear();
  const decide = async (id: string) => turn.resolveRequest({ resolution: {
    requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(id),
  } });
  for (const id of ['cancel', 'decline']) assertGrantRefused(await decide(id));
  assert.equal((await decide('cancel-2')).status, 'delivered');
  assert.deepEqual(run.process().sentMessages.at(-1), {
    id: 'tool', result: { action: 'cancel', _meta: { codex_approval_cancellation_reason: 'user' } },
  });
  terminal.resolve();
  await read();
  await run.session.close({ reason: 'other' });
});

for (const [label, action] of [['Decline', 'decline'], ['Deny', 'decline'], ['Cancel', 'cancel']] as const) {
  test(`revoked approval still permits the offered MCP elicitation ${label}`, async (t) => {
    const terminal = hold(t);
    const prompt: CodexJsonObject = label === 'Decline'
      ? { mode: 'url', url: 'https://example.test/login', elicitationId: 'login' }
      : { mode: 'form', requestedSchema: { type: 'object', properties: {} }, _meta: { persist: ['session'] } };
    const run = await approvedSession(t, { turn: ({ threadId, turnId }) => ({
      terminalAfter: terminal.promise,
      afterReceipt: [{ id: 'prompt', method: 'mcpServer/elicitation/request', params: {
        threadId, turnId, serverName: 'tickets', message: 'Continue?', ...prompt,
      } }],
    }) });
    const turn = run.session.startTurn(task);
    const read = () => settleWithin(Array.fromAsync(readProviderOutputs(turn.outputs)), 'the next turn boundary');
    const opened = (await read()).find((output) => output.kind === 'event' && output.event.type === 'request.opened');
    assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
    const request = opened.event.payload.request;
    assert.ok(request.requestKind === 'elicitation');
    const [field] = request.fields;
    assert.ok(field?.kind === 'single_select');
    run.approvals.clear();
    const select = async (value: string) => turn.resolveRequest({ resolution: {
      requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: [{ fieldId: field.fieldId, kind: 'single_select', value }],
    } });
    for (const choice of field.options) {
      if (!['Decline', 'Deny', 'Cancel'].includes(choice.label)) assertGrantRefused(await select(choice.value));
    }
    const refusal = field.options.find((option) => option.label === label);
    assert.ok(refusal);
    assert.equal((await select(refusal.value)).status, 'delivered');
    assert.deepEqual(run.process().sentMessages.at(-1), { id: 'prompt', result: { action } });
    terminal.resolve();
    await read();
    await run.session.close({ reason: 'other' });
  });
}


for (const scenario of ['changed workspace', 'changed catalog', 'unfinished destination', 'unchanged'] as const) {
  test(`pending approval during steering with ${scenario}`, async (t) => {
    const terminal = hold(t);
    const gate = hold(t);
    const paused = hold(t);
    let checking = false;
    let catalogRead = false;
    const run = await approvedSession(t, {
      reads: {
        'account/read': () => {
          const result = verificationAccount('user-one', checking && scenario === 'changed workspace' ? 'workspace-two' : 'workspace-one');
          if (checking && catalogRead) {
            paused.resolve();
            return { result, after: gate.promise };
          }
          return { result };
        },
        'modelProvider/list': () => {
          if (!checking || scenario !== 'unfinished destination') return { result: {
            defaultProviderId: 'openai', canChangeDefault: false, data: [
              { id: 'openai', name: 'OpenAI', canEdit: false, baseUrl: null, settings: { type: 'openai' } },
            ],
          } };
          paused.resolve();
          return { result: { defaultProviderId: 'other', canChangeDefault: false, data: [] }, after: gate.promise };
        },
        'model/list': (call) => {
          if (!checking) return verificationModels(call);
          catalogRead = true;
          if (scenario !== 'changed catalog') return verificationModels(call);
          const data = CODEX_EFFECTIVE_CONFIGURATION.modelList.data.filter((entry) => entry.model !== 'gpt-5.6-luna');
          return { result: { data, nextCursor: null } };
        },
      },
      turn: ({ threadId, turnId }) => ({ terminalAfter: terminal.promise, afterReceipt: [
        { id: 'pending', method: 'item/commandExecution/requestApproval', params: {
          threadId, turnId, itemId: 'command', command: 'pnpm test', availableDecisions: ['accept', 'decline'],
        } },
      ] }),
    });
    const turn = run.session.startTurn(task);
    const read = () => settleWithin(Array.fromAsync(readProviderOutputs(turn.outputs)), 'the next turn boundary');
    const opened = (await read()).find((output) => output.kind === 'event' && output.event.type === 'request.opened');
    assert.ok(opened?.kind === 'event' && opened.event.type === 'request.opened');
    const requestId = opened.event.payload.request.requestId;
    const decide = async (id: string) => turn.resolveRequest({ resolution: {
      requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(id),
    } });
    assert.equal(run.session.steering.kind, 'supported');
    const cancel = new AbortController();
    checking = true;
    const steering = run.session.steering.steerTurn({ turnId: task.turnId, parts: task.parts, signal: cancel.signal });
    await settleWithin(Promise.race([steering, paused.promise]), 'steer guard');
    assertGrantRefused(await decide('accept'));
    if (scenario === 'changed workspace') assert.equal(catalogRead, false);
    if (scenario !== 'unchanged') cancel.abort();
    checking = false;
    gate.resolve();
    await steering;
    if (scenario === 'unchanged') {
      assert.equal((await decide('accept')).status, 'delivered');
    } else {
      assertGrantRefused(await decide('accept'));
      assert.equal((await decide('decline')).status, 'delivered');
    }
    terminal.resolve();
    await read();
    if (scenario !== 'unchanged') await assertUnsent(run);
  });
}
