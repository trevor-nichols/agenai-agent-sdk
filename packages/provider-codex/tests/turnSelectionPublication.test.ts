// ------------------------------------------------------------------------------------------------
//                turnSelectionPublication.test.ts - Exact selection evidence at the last public pull
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { inspect } from 'node:util';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { parseCodexTurnSelection } from '../src/index.js';
import { createCodexCredentialBoundary } from '../src/node/credentialBoundary.js';
import { createCodexCredentialSet } from '../src/node/credentials.js';
import { createCodexDisplay } from '../src/node/displayText.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { attachCodexTurnSelection } from '../src/node/turn/selectionPublication.js';
import { readEventsUntil, readProviderOutputs, waitUntil } from './support/providerExecutionReader.js';
import { codexSessionInput } from './support/codexHarness.js';
import { ordinary, report, unavailable } from './support/selectionTurn.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { verificationAccount } from './support/verificationPeer.js';
import { admissionHost, approvedSession, assertUnsent, submit, task } from './support/verifiedSession.js';

const protectedResult = { kind: 'unavailable', reason: 'protected' };
const fresh = 'native-model-new';

function settings(threadId: string, model = fresh) {
  return { method: 'thread/settings/updated', params: {
    threadId, threadSettings: { model, effort: 'high', modelProvider: 'openai' },
  } };
}

for (const status of ['idle', 'notLoaded', 'systemError', 'child', 'active', 'competing', 'conflicting', 'historical']) {
  test(`steering respects a live metadata reply after matching settings (${status})`, async (t) => {
    const end = Promise.withResolvers<void>();
    t.after(() => end.resolve());
    const run = await approvedSession(t, {
      reads: { 'thread/read': ({ params }) => {
        const threadId = String(params.threadId);
        const model = 'gpt-5.6-luna';
        run.process().push({ method: 'thread/settings/updated', params: {
          threadId, threadSettings: { model, modelProvider: 'openai', effort: 'low' },
        } });
        const history = ['competing', 'conflicting', 'historical'].includes(status);
        return { result: { thread: {
          id: status === 'child' ? 'other' : threadId, model, modelProvider: 'openai',
          reasoningEffort: status === 'conflicting' ? 'high' : 'low',
          status: { type: history ? 'active' : status === 'child' ? 'idle' : status },
          turns: history ? [{ id: 'other', status: status === 'competing' ? 'inProgress' : 'completed', items: [] }] : [],
        } } };
      } },
      turn: () => ({ terminalAfter: end.promise }),
    });
    const { outputs } = run.session.startTurn(task);
    await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the active turn');
    await waitUntil(() => run.peer.receipts('thread/read').length === 1, 'the metadata reply');
    const { steering } = run.session;
    assert.equal(steering.kind, 'supported');
    const result = await steering.steerTurn({ turnId: task.turnId, parts: task.parts });
    const inactive = ['idle', 'systemError', 'notLoaded'].includes(status);
    if (inactive) run.process().push({ method: 'thread/status/changed', params: {
      threadId: run.session.binding.conversationId, status: { type: 'active', activeFlags: [] },
    } });
    end.resolve();
    const allowed = ['active', 'child', 'historical'].includes(status);
    assert.equal(result.status, allowed ? 'delivered' : 'rejected');
    assert.equal(run.peer.writes('turn/steer').length, allowed ? 1 : 0);
    const selection = report(await Array.fromAsync(readProviderOutputs(outputs)));
    assert.equal(selection.kind, status === 'competing' ? 'unavailable' : status === 'conflicting' ? 'conflict' : 'reported');
    if (inactive) await assertUnsent(run);
    if (status === 'competing') {
      await assertUnsent(run);
      run.process().push(turnCompleted(run.session.binding.conversationId, 'other'));
      await submit(run.session, { turnId: parseAgentTurnId('fresh') });
    }
  });
}

for (const source of ['settings', 'read']) {
  test(`late ${source} evidence after an idle status cannot establish a turn's selection`, async (t) => {
    const end = Promise.withResolvers<void>();
    t.after(() => end.resolve());
    const idle = (threadId: string) => ({ method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } });
    const run = await approvedSession(t, {
      reads: { 'thread/read': ({ params }) => {
        const id = String(params.threadId);
        run.process().push(idle(id));
        return { result: { thread: {
          id, status: { type: 'active' }, model: fresh, modelProvider: 'openai', reasoningEffort: 'high', turns: [],
        } } };
      } },
      turn: ({ threadId }) => source === 'read' ? { terminalAfter: end.promise } : { beforeReceipt: [idle(threadId), settings(threadId)] },
    });
    const outputs = submit(run.session);
    if (source === 'read') await waitUntil(() => run.peer.receipts('thread/read').length === 1, 'the late probe');
    end.resolve();
    unavailable(await outputs, 'missing_settings');
  });
}

for (const target of ['primary', 'child']) {
  test(`only the bound thread can invalidate the opening scope before receipt (${target})`, async (t) => {
    const run = await approvedSession(t, { beforeOpening: (_method, id) => [
      { method: 'thread/settings/updated', params: {
        threadId: target === 'primary' ? id : 'child', threadSettings: { cwd: '/other/project' },
      } },
    ] });
    if (target === 'child') await submit(run.session);
    else await assertUnsent(run);
  });
}

for (const event of ['matching completion', 'child completion', 'idle', 'notLoaded', 'systemError']) {
  test(`a delayed resume snapshot respects the newer ${event}`, async (t) => {
    const change = (threadId: string, type: string) => ({ method: 'thread/status/changed', params: { threadId, status: { type } } });
    const inactive = ['idle', 'notLoaded', 'systemError'].includes(event);
    const matches = event === 'matching completion';
    const run = await approvedSession(t, {
      resumedThread: { status: { type: 'active' }, turns: [{ id: 'old', status: 'inProgress', items: [] }] },
      beforeOpening(method, id) {
        if (method !== 'thread/resume') return [];
        return inactive ? [change(id, event)] : [turnStarted(id, 'old'), turnCompleted(matches ? id : 'child', 'old')];
      },
    });
    const { binding } = run.session;
    await run.session.close({ reason: 'other' });
    const { resumption } = run.adapter;
    assert.equal(resumption.kind, 'supported');
    const session = await resumption.resumeSession({ ...(await run.approve('fresh')).input, binding });
    if (inactive) {
      run.process(1).push(change(binding.conversationId, 'active'));
      run.process(1).push(turnCompleted(binding.conversationId, 'old'));
    }
    if (matches) await submit(session);
    else await assertUnsent({ session, peer: run.peer });
    await session.close({ reason: 'other' });
  });
}

for (const named of [true, false]) {
  test(`ordinary resume with ${named ? 'named' : 'unnamed'} active work cannot attribute the next settings`, async (t) => {
    const { session, fixture, peer } = await ordinary(t, {
      resumedThread: { status: { type: 'active' }, turns: named ? [{ id: 'old', status: 'inProgress', items: [] }] : [] },
      turn: ({ threadId }) => ({ beforeReceipt: [settings(threadId)] }),
    });
    const { binding } = session;
    await session.close({ reason: 'other' });
    const { resumption } = fixture.instance.adapter;
    assert.equal(resumption.kind, 'supported');
    const resumed = await resumption.resumeSession({ ...codexSessionInput(fixture, { sessionId: 'resumed' }), binding });
    unavailable(await submit(resumed), 'ambiguous_turn');
    assert.equal(peer.writes('turn/start').length, 1);
    await resumed.close({ reason: 'other' });
  });
}

async function run(t: TestContext, model = fresh) {
  const { session } = await approvedSession(t, { turn: ({ threadId }) => ({ beforeReceipt: [settings(threadId, model)] }) });
  const outputs = await submit(session);
  const terminal = outputs.find((output) => output.kind === 'event' && output.event.type === 'turn.completed');
  assert.ok(terminal?.kind === 'event' && terminal.event.type === 'turn.completed');
  assert.equal(terminal.event.payload.outcome, 'completed');
  const report = parseCodexTurnSelection(terminal.evidence);
  const stored = JSON.stringify(terminal);
  await session.close({ reason: 'other' });
  assert.deepEqual(parseCodexTurnSelection(JSON.parse(stored).evidence), report);
  return { terminal, report };
}

test('private account values and host revisions cannot be published as mismatched models', async (t) => {
  for (const value of ['user-one', 'private-revision']) {
    const { terminal, report } = await run(t, value);
    assert.deepEqual(report, protectedResult);
    assert.ok(!JSON.stringify(terminal.evidence).includes(value));
  }
});

test('queued evidence rechecks a newly learned secret and a changed display policy on the final pull', async (t) => {
  const { terminal, report } = await run(t);
  assert.equal(report.kind, 'reported');
  for (const cause of ['credential', 'policy', 'omission', 'throws']) {
    const set = createCodexCredentialSet();
    let pending = true;
    const display = createCodexDisplay((text) => {
      if (pending || text !== fresh || cause === 'credential') return text;
      if (cause === 'throws') throw new Error('private failure');
      return cause === 'omission' ? undefined : report.requested.model!;
    }, set);
    const saved = attachCodexTurnSelection(terminal, report, display);
    assert.equal(saved.event, terminal.event);
    assert.deepEqual(parseCodexTurnSelection(saved.evidence), report);
    pending = false;
    if (cause === 'credential') {
      set.learnConfiguration({ config: { mcp_servers: { example: { http_headers: { Authorization: fresh } } } } });
      assert.ok(set.exposes(fresh));
    }
    const published = createCodexCredentialBoundary(set).outbound(saved);
    assert.equal(published.event, terminal.event);
    assert.deepEqual(parseCodexTurnSelection(published.evidence), protectedResult);
    assert.ok(!JSON.stringify(published).includes(fresh));
  }
});

test('changed references, protected reroutes and oversized data cannot produce a partial report', async (t) => {
  const { terminal, report } = await run(t);
  assert.equal(report.kind, 'reported');
  const set = createCodexCredentialSet({ values: ['private-route', 'reported'] });
  const display = createCodexDisplay(undefined, set);
  const boundary = createCodexCredentialBoundary(set);
  const parse = (selection: typeof report) =>
    parseCodexTurnSelection(boundary.outbound(attachCodexTurnSelection(terminal, selection, display)).evidence);
  assert.deepEqual(parse(report), report);
  assert.deepEqual(parse({ ...report, threadId: 'another' }), protectedResult);
  assert.deepEqual(parse({ ...report, turnId: 'another' }), protectedResult);
  const route = { fromModel: 'a', toModel: 'b', reason: 'private-route' };
  assert.deepEqual(parse({ ...report, reroutes: [route] }), protectedResult);
  const large = 'z'.repeat(512);
  const reroutes = Array.from({ length: 16 }, () => ({ fromModel: large, toModel: large, reason: large }));
  assert.deepEqual(parse({ ...report, reroutes }), { kind: 'unavailable', reason: 'limit' });
});

test('a protected reroute preserves the warning without exposing private fields through its text or evidence', async (t) => {
  const { session } = await approvedSession(t, { turn: ({ threadId, turnId }) => ({ beforeReceipt: [
    { method: 'model/rerouted', params: { threadId, turnId, fromModel: 'user-one', toModel: 'workspace-one', reason: 'private-revision' } },
  ] }) });
  const outputs = await submit(session);
  assert.doesNotMatch(JSON.stringify(outputs), /user-one|workspace-one|private-revision/u);
  assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
    && output.event.payload.code === 'codex_model_rerouted' && output.event.payload.message === 'Codex rerouted the requested model.'));
  const terminal = outputs.find((output) => output.kind === 'event' && output.event.type === 'turn.completed');
  assert.ok(terminal?.kind === 'event');
  assert.deepEqual(parseCodexTurnSelection(terminal.evidence), protectedResult);
});

const recoveryMessage = 'Signed in user-one on workspace-one';
const privateValues = /user-one|workspace-one|private-revision/u;

for (const [phase, code, fallback] of [
  ['Started', 'codex_auth_recovery_started', 'Codex is signing in to its model provider again.'],
  ['Completed', 'codex_auth_recovery_completed', 'Codex signed in to its model provider again.'],
]) {
  test(`verified auth recovery ${phase} keeps only the generic warning when the message repeats private account IDs`, async (t) => {
    const displayed: string[] = [];
    const method = `modelProvider/authRecovery${phase}`;
    const run = await approvedSession(t, {
      options: { displayPolicy: (value) => { displayed.push(value); return value; } },
      turn: ({ threadId, turnId }) => ({ beforeReceipt: [
        settings(threadId),
        { method, params: { threadId, turnId, provider: 'openai', message: recoveryMessage } },
      ] }),
    });
    const outputs = await submit(run.session);
    assert.doesNotMatch(JSON.stringify(outputs), privateValues);
    assert.doesNotMatch(JSON.stringify(displayed), privateValues);
    const selection = report(outputs);
    assert.equal(selection.kind, 'reported');
    assert.equal(selection.admission, 'invalidated');
    const warning = outputs.find((output) => output.kind === 'event' && output.event.type === 'runtime.warning');
    assert.ok(warning?.kind === 'event' && warning.event.type === 'runtime.warning');
    assert.equal(warning.event.payload.code, code);
    assert.equal(warning.event.payload.message, fallback);
    assert.equal(warning.evidence?.source, method);
    assert.deepEqual(warning.evidence.data, { threadId: selection.threadId, turnId: selection.turnId });
    await assertUnsent(run);
  });
}

test('auth recovery retains safe verified messages and leaves ordinary driver text unchanged', async (t) => {
  for (const verified of [true, false]) {
    const message = verified ? 'Signed in again.' : recoveryMessage;
    const open = verified ? approvedSession : ordinary;
    const { session } = await open(t, { turn: ({ threadId, turnId }) => ({ afterReceipt: [
      { method: 'modelProvider/authRecoveryCompleted', params: { threadId, turnId, provider: 'openai', message } },
    ] }) });
    const outputs = await submit(session);
    assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
      && output.event.payload.message === message));
  }
});

for (const cancel of [true, false]) {
  test(`a ${cancel ? 'canceled' : 'superseded'} compaction read cannot settle newer native activity`, async (t) => {
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const run = await approvedSession(t, { reads: {
      'thread/read': ({ params }) => ({ after: release.promise, result: { thread: {
        id: params.threadId!, cwd: run.workingDirectory, modelProvider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'low',
        status: { type: 'idle' },
      } } }),
    } });
    const { operations, binding: { conversationId: threadId } } = run.session;
    assert.equal(operations.kind, 'supported');
    const stop = new AbortController();
    const invocation = Promise.resolve(operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId('compact-context'),
        expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact'), signal: stop.signal,
    }));
    const result = cancel ? invocation.then((answer) => assert.equal(answer.status, 'canceled'))
      : assert.rejects(invocation, /codex_verification_refused/u);
    await waitUntil(() => run.peer.writes('thread/read').length === 1, 'the pending compaction read');
    if (cancel) {
      stop.abort();
      await result;
    }
    const status = (type: string) => run.process().push({ method: 'thread/status/changed', params: { threadId, status: { type } } });
    status('active');
    release.resolve();
    await waitUntil(() => run.peer.receipts('thread/read').length === 1, 'the late idle snapshot');
    await result;
    assert.equal(run.peer.writes('thread/compact/start').length, 0);
    await assertUnsent(run);
    status('idle');
    await submit(run.session);
  });
}

for (const earlier of ['completion', 'interrupted', 'callback']) {
  test(`verified compaction ignores prior turn traffic (${earlier}) and preserves the session`, async (t) => {
    const run = await approvedSession(t, { reads: {
      'thread/read': ({ params }) => ({ result: { thread: {
        id: params.threadId!, cwd: run.workingDirectory, modelProvider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'low',
        status: { type: 'idle' },
      } } }),
    } });
    const { operations, binding: { conversationId: threadId } } = run.session;
    assert.equal(operations.kind, 'supported');
    if (earlier === 'interrupted') {
      run.process().push(turnStarted(threadId, 'old'));
      run.process().push({ method: 'turn/completed', params: { threadId, turn: { id: 'old', items: [], status: 'interrupted' } } });
    } else if (earlier === 'completion') run.process().push(turnCompleted(threadId, 'old'));
    const result = await operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId('compact-context'),
        expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact'),
      onProviderExecutionStarted() {
        if (earlier === 'callback') run.process().push(turnCompleted(threadId, 'old'));
      },
    });
    assert.equal(result.status, 'completed');
    assert.equal(run.peer.writes('thread/compact/start').length, 1);
    await submit(run.session);
    assert.equal(run.peer.writes('turn/start').length, 1);
  });
}

test('verified compaction withholds a private provider field from recovery evidence', async (t) => {
  const run = await approvedSession(t, { reads: {
    'thread/read': ({ params }) => ({ result: { thread: {
      id: params.threadId!, cwd: run.workingDirectory, modelProvider: 'openai', model: 'gpt-5.6-luna', reasoningEffort: 'low',
      status: { type: 'idle' },
    } } }),
    'thread/compact/start': ({ params }) => {
      run.process().push({ method: 'modelProvider/authRecoveryStarted', params: {
        threadId: params.threadId!, turnId: 'turn-compact-1', provider: 'private-revision', message: 'Signing in.',
      } });
      return undefined;
    },
  } });
  const { operations } = run.session;
  assert.equal(operations.kind, 'supported');
  const outputs: AgentProviderOutput[] = [];
  const result = await operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId('compact-context'),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('compact'),
    onOutput: (output) => { outputs.push(output); },
  });
  assert.equal(result.status, 'completed');
  assert.doesNotMatch(JSON.stringify(outputs), privateValues);
  assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
    && output.event.payload.code === 'codex_auth_recovery_started'
    && output.event.payload.message === 'Codex is signing in to its model provider again.'));
  await assertUnsent(run);
});

for (const phase of ['discovery', 'opening']) {
  test(`a missing email at dispatch does not expose the address observed during ${phase}`, async (t) => {
    const email = 'previous@example.test';
    const account = verificationAccount('user-one', 'workspace-one');
    let seen = false;
    const run = await approvedSession(t, {
      reads: { 'account/read': ({ purpose }) => {
        const opening = purpose === 'session';
        if (!seen && (phase === 'opening' ? opening : !opening)) {
          seen = true;
          return { result: { ...account, account: { ...account.account, email } } };
        }
        return { result: account };
      } },
      turn: ({ threadId, turnId }) => ({ beforeReceipt: [
        { method: 'modelProvider/authRecoveryStarted', params: { threadId, turnId, provider: 'openai', message: 'Recovering ' + email } },
      ] }),
    });
    const outputs = await submit(run.session);
    assert.ok(seen);
    assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
      && output.event.payload.code === 'codex_auth_recovery_started'));
    assert.doesNotMatch(JSON.stringify(outputs), /previous@example\.test/u);
    await run.session.close({ reason: 'other' });
  });
}

test('verified warnings and failures protect account text without changing typed recovery', async (t) => {
  const displayed: string[] = [];
  const error = { message: 'user-one switched from workspace-one', codexErrorInfo: 'unauthorized' };
  const run = await approvedSession(t, {
    options: { displayPolicy(value) { displayed.push(value); return value; } },
    turn: ({ threadId, turnId }): { afterReceipt: CodexAppServerInboundMessage[] } => ({ afterReceipt: [
      { method: 'warning', params: { threadId, turnId, message: error.message } },
      { method: 'warning', params: { threadId, turnId, message: 'A safe notice.' } },
      { method: 'error', params: { threadId, turnId, error, willRetry: true } },
      { method: 'turn/completed', params: { threadId, turn: { id: turnId, items: [], status: 'failed', error } } },
    ] }),
  });
  const outputs = await submit(run.session);
  assert.doesNotMatch(JSON.stringify([outputs, displayed]), privateValues);
  const warnings: string[] = [];
  const errors: string[] = [];
  for (const output of outputs) {
    if (output.kind !== 'event') continue;
    const { event } = output;
    if (event.type === 'runtime.warning') warnings.push(event.payload.message);
    if (event.type === 'runtime.retrying' || event.type === 'turn.completed') {
      const failure = event.payload.error;
      assert.equal(failure?.code, 'codex_unauthorized');
      assert.deepEqual(failure?.recovery, { kind: 'user_action', action: 'authenticate' });
      errors.push(event.type);
    }
  }
  assert.deepEqual(warnings, ['Codex app-server reported a warning.', 'A safe notice.']);
  assert.deepEqual(errors, ['runtime.retrying', 'turn.completed']);
});

for (const method of ['thread/start', 'turn/start']) {
  test(`verified ${method} refuses without exposing the account in JSON-RPC text or data`, async (t) => {
    const run = await admissionHost(t, { reads: { [method]: () => ({ error: {
      code: -32000, message: 'Cannot use user-one', data: { details: [{ 'workspace-one': 'private-revision' }] },
    } }) } });
    const { input } = await run.approve();
    await assert.rejects(async () => {
      const session = await run.adapter.createSession(input);
      await submit(session);
    }, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(inspect(error, { depth: null }), privateValues);
      assert.equal('code' in error && error.code, -32000);
      return true;
    });
    assert.equal(run.peer.writes(method).length, 1);
  });
}

test('verified nested tool failures protect the display policy, collaboration state and native evidence', async (t) => {
  const displayed: string[] = [];
  const message = 'Cannot use user-one or workspace-one';
  const run = await approvedSession(t, {
    options: { displayPolicy(value) { displayed.push(value); return value; } },
    turn: ({ threadId, turnId }) => {
      const item = (data: CodexJsonObject) => ({ method: 'item/completed', params: { threadId, turnId, item: data } });
      const agent = { type: 'collabAgentToolCall', senderThreadId: threadId, receiverThreadIds: ['child'], status: 'completed' };
      return { afterReceipt: [
        item({ ...agent, id: 'spawn', tool: 'spawnAgent', agentsStates: { child: { status: 'running' } } }),
        item({ ...agent, id: 'wait', tool: 'wait', agentsStates: { child: { status: 'errored', message } } }),
        item({ type: 'mcpToolCall', id: 'ticket', status: 'failed', server: 'tracker', tool: 'read', arguments: {}, error: { message } }),
      ] };
    },
  });
  const outputs = await submit(run.session);
  assert.doesNotMatch(JSON.stringify([outputs, displayed]), privateValues);
  assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'collaboration.updated'
    && output.event.payload.node.outcome?.kind === 'failed'));
  assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'item.completed'
    && output.event.providerRefs?.itemId === 'ticket'));
});

test('an incomplete account cannot expose new identity values through later recovery warnings', async (t) => {
  const terminal = Promise.withResolvers<void>();
  t.after(() => terminal.resolve());
  const displayed: string[] = [];
  const changed = verificationAccount('user-other', null);
  let switchAccount = false;
  const run = await approvedSession(t, {
    options: { displayPolicy(value) { displayed.push(value); return value; } },
    reads: { 'account/read': () => ({ result: switchAccount
      ? { ...changed, account: { ...changed.account, email: 'other@example.invalid' } }
      : verificationAccount('user-one', 'workspace-one') }) },
    turn: () => ({ terminalAfter: terminal.promise }),
  });
  const { outputs } = run.session.startTurn(task);
  await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the active turn');
  switchAccount = true;
  assert.equal(run.session.steering.kind, 'supported');
  assert.equal((await run.session.steering.steerTurn({ turnId: task.turnId, parts: task.parts })).status, 'rejected');
  const threadId = run.peer.writes('turn/start')[0]!.params!.threadId!;
  run.process().push({ method: 'modelProvider/authRecoveryStarted', params: {
    threadId, provider: 'openai', message: 'Recovering user-other as other@example.invalid',
  } });
  terminal.resolve();
  const rest = await Array.fromAsync(readProviderOutputs(outputs));
  assert.ok(rest.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning'));
  assert.doesNotMatch(JSON.stringify([rest, displayed]), /user-other|other@example\.invalid/u);
});
