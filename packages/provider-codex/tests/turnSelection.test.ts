// ------------------------------------------------------------------------------------------------
//                turnSelection.test.ts - Native selection intervals through the public Codex drivers
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  parseAgentApprovalOptionId, parseAgentEnvironmentId, parseAgentProviderHistoryAnchor, parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_VERIFICATION_VERSION, createCodexProviderDriver, createVerifiedCodexProvider } from '../src/node/index.js';
import { ordinary, report, turnActivity, unavailable } from './support/selectionTurn.js';
import { providerOutputIterator, readEventsUntil, readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createSeamsInstance } from './support/seamsInstance.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { DEFAULT_PRESET, PLAN_PRESET, mode } from './support/turnPlanCodex.js';
import { createVerificationPeer } from './support/verificationPeer.js';
import { approvedSession, assertUnsent, submit, task } from './support/verifiedSession.js';

const requested = { model: 'gpt-5.6-luna', reasoningEffort: 'low' };
const selected = { ...requested, modelProvider: 'openai' };
const different = { model: 'gpt-6-sol', reasoningEffort: null, modelProvider: 'openai' };
const second = { turnId: parseAgentTurnId('second') };

function hold(t: TestContext) {
  const latch = Promise.withResolvers<void>();
  t.after(() => latch.resolve());
  return latch;
}

function settings(threadId: string, { model, reasoningEffort, modelProvider }: typeof selected | typeof different = selected) {
  return { method: 'thread/settings/updated', params: { threadId, threadSettings: { model, effort: reasoningEffort, modelProvider } } };
}

function active(id: string) {
  return { id, ...selected, turns: [], status: { type: 'active', activeFlags: [] } };
}

// ------------------------------------------------------------------------------------------------
//                Start, receipt and completion
// ------------------------------------------------------------------------------------------------

test('a synchronous pre-receipt correction and its duplicate describe the native selection, even on failure', async (t) => {
  const receipt = hold(t);
  const { session, peer } = await approvedSession(t, { turn: ({ threadId }) => ({
    beforeReceipt: [settings(threadId, different)], receiptAfter: receipt.promise,
    afterReceipt: [settings(threadId, different)], status: 'failed',
  }) });
  const outputs = submit(session);
  await waitUntil(() => peer.writes('turn/start').length === 1, 'the first task write');
  assert.equal(peer.receipts('turn/start').length, 0);
  assert.equal(peer.writes('thread/read').length, 0);
  receipt.resolve();
  assert.deepEqual(report(await outputs, 'failed'), {
    kind: 'reported', threadId: session.binding.conversationId, turnId: 'native-1', requested, observed: different,
    source: 'settings_update', reroutes: [], admission: 'checked_before_send',
  });
  assert.equal(peer.writes('thread/read').length, 0);
  assert.equal(peer.writes('turn/start').length, 1);
});

test('a post-receipt effort correction is reported separately from the requested effort', async (t) => {
  const corrected = { ...selected, reasoningEffort: 'high' };
  const { session } = await approvedSession(t, { turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, corrected)] }) });
  const selection = report(await submit(session));
  assert.equal(selection.kind, 'reported');
  assert.deepEqual(selection.requested, requested);
  assert.deepEqual(selection.observed, corrected);
  assert.equal(selection.source, 'settings_update');
});

test('completion before acknowledgment seals the observations before a later settings change', async (t) => {
  const { session } = await approvedSession(t, { turn: ({ threadId, turnId }) => ({
    beforeReceipt: [
      settings(threadId),
      turnCompleted(threadId, turnId),
      settings(threadId, different),
    ],
  }) });
  const selection = report(await submit(session));
  assert.equal(selection.kind, 'reported');
  assert.deepEqual(selection.observed, selected);
});

for (const watch of [false, true]) {
  test(`pre-admission settings in the ${watch ? 'client queue and in-flight receive' : 'transport backlog'} cannot prove the turn`, async (t) => {
    const { session, child } = await ordinary(t, {});
    const stale = settings(session.binding.conversationId);
    const stop = new AbortController();
    t.after(() => stop.abort());
    if (watch) {
      assert.equal(session.environment.kind, 'read_and_watch');
      const stream = session.environment.watchEnvironment({
        signal: stop.signal, environmentId: parseAgentEnvironmentId('selection-watch'),
      })[Symbol.asyncIterator]();
      const routed = stream.next();
      child.push(stale);
      child.push({ method: 'skills/changed', params: {} });
      assert.ok(!(await settleWithin(routed, 'the frame after the stale client update')).done);
    }
    const outputs = await submit(session, { onProviderExecutionStarted() {
      // Synchronous stdout acceptance precedes admission. The receiver can resume only after it.
      child.push(stale);
      child.push(settings(session.binding.conversationId, different));
    } });
    unavailable(outputs, 'missing_settings');
  });
}

for (const method of ['turn/started', 'turn/completed']) {
  test(`a competing same-thread ${method} makes settings ambiguous`, async (t) => {
    const { session } = await approvedSession(t, { turn: ({ threadId }) => {
      return method === 'turn/started'
        ? { beforeReceipt: [settings(threadId), turnStarted(threadId, 'another')] }
        : { beforeReceipt: [settings(threadId)], afterReceipt: [turnCompleted(threadId, 'another')] };
    } });
    unavailable(await submit(session), 'ambiguous_turn');
  });
}

test('the primary turn excludes child updates and keeps only its own ordered reroutes and warnings', async (t) => {
  const first = { fromModel: requested.model, toModel: 'gpt-6-sol', reason: 'capacity' };
  const last = { fromModel: first.toModel, toModel: 'gpt-6-luna', reason: 'policy' };
  const { session } = await ordinary(t, { turn: ({ threadId, turnId }) => ({
    beforeReceipt: [
      settings(threadId), settings('child', different), turnStarted('child', 'child-turn'),
      { method: 'model/rerouted', params: { threadId, turnId, ...first } },
    ],
    afterReceipt: [
      turnActivity('item/started', threadId, 'previous'),
      turnActivity('thread/prediction/updated', threadId, 'previous'),
      turnActivity('thread/readState/changed', threadId, 'previous'),
      { method: 'model/rerouted', params: { threadId: 'child', turnId, ...last } },
      { method: 'model/rerouted', params: { threadId, turnId: 'previous', ...first } },
      { method: 'model/rerouted', params: { threadId, turnId, ...last } },
    ],
  }) });
  const outputs = await submit(session);
  assert.deepEqual(report(outputs), {
    kind: 'reported', threadId: session.binding.conversationId, turnId: 'native-1', admission: 'unchecked',
    requested: { model: null, reasoningEffort: null }, observed: selected, source: 'settings_update', reroutes: [first, last],
  });
  assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
    && output.event.payload.code === 'codex_model_rerouted' && output.event.providerRefs?.conversationId === session.binding.conversationId
    ? [output.event.payload.context?.status] : []), [first.reason, last.reason]);
});

for (const count of [16, 17]) {
  test(`${count} matching reroutes are ${count === 16 ? 'preserved in order' : 'too many to report'}`, async (t) => {
    const reroutes = Array.from({ length: count }, (_, index) => ({
      fromModel: `m-${index}`, toModel: `m-${index + 1}`, reason: 'capacity',
    }));
    const { session } = await ordinary(t, { turn: ({ threadId, turnId }) => ({
      beforeReceipt: [settings(threadId), { method: 'model/rerouted', params: { threadId, turnId: 'old', ...reroutes[0]! } }],
      afterReceipt: reroutes.map((change) => ({ method: 'model/rerouted', params: { threadId, turnId, ...change } })),
    }) });
    const outputs = await submit(session);
    if (count === 17) return unavailable(outputs, 'limit');
    const selection = report(outputs);
    assert.equal(selection.kind, 'reported');
    assert.deepEqual(selection.reroutes, reroutes);
  });
}

// ------------------------------------------------------------------------------------------------
//                One optional read while the same turn is active
// ------------------------------------------------------------------------------------------------

test('a named receipt identifies active metadata before the start notification', async (t) => {
  const run = await approvedSession(t, { reads: {
    'turn/start': ({ count }) => count === 1 ? { result: { turn: { id: 'early', status: 'inProgress', items: [] } } } : undefined,
    'thread/read': ({ params }) => ({ result: { thread: active(String(params.threadId)) } }),
  } });
  const first = submit(run.session);
  await waitUntil(() => run.peer.receipts('thread/read').length === 1, 'the active metadata');
  const thread = run.session.binding.conversationId;
  run.process().push(turnStarted(thread, 'early'));
  run.process().push(turnCompleted(thread, 'early'));
  assert.equal(report(await first).kind, 'reported');
  await submit(run.session, second);
  assert.equal(run.peer.writes('turn/start').length, 2);
});

test('unchanged turns each require fresh metadata from their own session with history disabled', async (t) => {
  const ends = [hold(t), hold(t)];
  const { session, peer } = await approvedSession(t, {
    reads: { 'thread/read': ({ params, count }) => ({
      result: { thread: { ...active(String(params.threadId)), reasoningEffort: count === 1 ? 'low' : null } },
    }) },
    turn: ({ count }) => ({ terminalAfter: ends[count - 1]!.promise }),
  });
  for (const [index, end] of ends.entries()) {
    const outputs = submit(session, index ? second : {});
    await waitUntil(() => peer.receipts('thread/read').length === index + 1, 'fresh active metadata');
    end.resolve();
    assert.deepEqual(report(await outputs), {
      kind: 'reported', threadId: session.binding.conversationId, turnId: `native-${index + 1}`, requested,
      observed: { ...selected, reasoningEffort: index ? null : 'low' }, source: 'active_thread_read',
      admission: 'checked_before_send', reroutes: [],
    });
  }
  assert.deepEqual(peer.writes('thread/read').map(({ params }) => params),
    Array(2).fill({ threadId: session.binding.conversationId, includeTurns: false }));
  assert.equal(peer.processes.filter(({ purpose }) => purpose === 'session').length, 1);
  assert.equal(peer.writes('turn/start').length, 2);
});

async function pendingMetadata(t: TestContext) {
  const reply = hold(t);
  const end = hold(t);
  const run = await ordinary(t, {
    reads: { 'thread/read': ({ params }) => ({ after: reply.promise, result: { thread: active(String(params.threadId)) } }) },
    turn: () => ({ terminalAfter: end.promise }),
  });
  return { ...run, reply, end };
}

for (const first of ['read', 'completion']) {
  test(`metadata and completion delivered together count in native order with ${first} first`, async (t) => {
    const { session, peer, reply, end } = await pendingMetadata(t);
    const outputs = submit(session);
    await waitUntil(() => peer.writes('thread/read').length === 1, 'the pending metadata read');
    if (first === 'completion') {
      end.resolve();
      reply.resolve();
      return unavailable(await outputs, 'missing_settings');
    }
    reply.resolve();
    end.resolve();
    const selection = report(await outputs);
    assert.equal(selection.kind, 'reported');
    assert.equal(selection.source, 'active_thread_read');
    assert.deepEqual(selection.observed, selected);
  });
}

for (const source of ['settings', 'active read']) {
  test(`a contradictory update after ${source} remains a conflict even if the last update matches`, async (t) => {
    const end = hold(t);
    const { session, peer, child } = await ordinary(t, {
      reads: { 'thread/read': ({ params }) => ({ result: { thread: active(String(params.threadId)) } }) },
      turn: ({ threadId }) => ({ beforeReceipt: source === 'settings' ? [settings(threadId)] : [], terminalAfter: end.promise }),
    });
    const outputs = submit(session);
    const receipt = source === 'settings' ? 'turn/start' : 'thread/read';
    await waitUntil(() => peer.receipts(receipt).length === 1, receipt);
    child.push(settings(session.binding.conversationId, different));
    child.push(settings(session.binding.conversationId));
    end.resolve();
    const selection = report(await outputs);
    assert.equal(selection.kind, 'conflict');
    assert.equal(selection.reason, 'settings_disagree');
  });
}

test('a partial correction can contradict a complete observation but cannot complete another partial update', async (t) => {
  const { session } = await ordinary(t, { turn: ({ count, threadId }) => {
    const partial = (threadSettings: Record<string, string>) => ({ method: 'thread/settings/updated', params: { threadId, threadSettings } });
    return { beforeReceipt: [
      count === 1 ? settings(threadId) : partial({ modelProvider: selected.modelProvider, effort: 'low' }),
      partial({ model: different.model }),
    ] };
  } });
  const conflict = report(await submit(session));
  assert.equal(conflict.kind, 'conflict');
  assert.equal(conflict.reason, 'settings_disagree');
  unavailable(await submit(session, second), 'missing_settings');
});

for (const response of ['wrong thread', 'idle', 'unsupported']) {
  test(`an active metadata reply of ${response} cannot substitute for a settings update`, async (t) => {
    const end = hold(t);
    const { session, peer } = await ordinary(t, {
      reads: { 'thread/read': ({ params }) => response === 'unsupported'
        ? { error: { code: -32601, message: 'Method not found.' } }
        : { result: { thread: response === 'idle'
          ? { ...active(String(params.threadId)), status: { type: 'idle' } } : active('other') } } },
      turn: () => ({ terminalAfter: end.promise }),
    });
    const outputs = submit(session);
    await waitUntil(() => peer.receipts('thread/read').length === 1, 'metadata refusal');
    end.resolve();
    unavailable(await outputs, 'missing_settings');
    assert.equal(peer.writes('thread/read').length, 1);
  });
}

test('an unanswered read blocks neither native approval nor completion and its late reply cannot affect the next turn', async (t) => {
  const reply = hold(t);
  const firstEnd = hold(t);
  const secondEnd = hold(t);
  const { session, peer } = await ordinary(t, {
    reads: { 'thread/read': ({ params }) => ({ after: reply.promise, result: { thread: active(String(params.threadId)) } }) },
    turn: ({ count, threadId, turnId }) => count === 1 ? {
      terminalAfter: firstEnd.promise, afterReceipt: [{ id: 'pending', method: 'item/commandExecution/requestApproval', params: {
        threadId, turnId, itemId: 'command', command: 'pnpm test', availableDecisions: ['accept', 'decline'],
      } }],
    } : { beforeReceipt: [settings(threadId, different)], terminalAfter: secondEnd.promise },
  });
  const turn = session.startTurn(task);
  const read = () => settleWithin(Array.fromAsync(readProviderOutputs(turn.outputs)), 'the next output boundary');
  const request = (await read()).find((output) => output.kind === 'event' && output.event.type === 'request.opened');
  assert.ok(request?.kind === 'event' && request.event.type === 'request.opened');
  assert.equal(peer.writes('thread/read').length, 1);
  const response = await turn.resolveRequest({ resolution: {
    requestKind: 'approval', requestId: request.event.payload.request.requestId,
    disposition: 'selected', optionId: parseAgentApprovalOptionId('decline'),
  } });
  assert.equal(response.status, 'delivered');
  firstEnd.resolve();
  const first = await read();
  unavailable(first, 'missing_settings');
  const next = submit(session, second);
  await waitUntil(() => peer.receipts('turn/start').length === 2, 'the next turn');
  reply.resolve();
  await waitUntil(() => peer.receipts('thread/read').length === 1, 'the late metadata reply');
  secondEnd.resolve();
  const selection = report(await next);
  assert.equal(selection.kind, 'reported');
  assert.deepEqual(selection.observed, different);
  unavailable(first, 'missing_settings');
  assert.equal(peer.writes('thread/read').length, 1);
});

test('interrupt and close settle while a metadata read remains unanswered', async (t) => {
  const { session, peer } = await pendingMetadata(t);
  const outputs = submit(session);
  await waitUntil(() => peer.writes('thread/read').length === 1, 'the pending metadata read');
  assert.equal(session.interruption.kind, 'supported');
  await session.interruption.interruptTurn({ turnId: task.turnId, reason: 'user_requested' });
  unavailable(await outputs, 'missing_settings', 'canceled');
  await settleWithin(session.close({ reason: 'other' }), 'close without the optional reply');
  assert.equal(peer.receipts('thread/read').length, 0);
  peer.assertClosed();
});

for (const loss of ['reader departure', 'process exit']) {
  test(`${loss} during a held read leaves no invented terminal or repeated dispatch`, async (t) => {
    const { session, peer, child } = await pendingMetadata(t);
    const { outputs } = session.startTurn(task);
    await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the native turn');
    await waitUntil(() => peer.writes('thread/read').length === 1, 'the pending metadata read');
    const reader = providerOutputIterator(outputs);
    if (loss === 'reader departure') {
      await reader.return?.();
      await waitUntil(() => peer.writes('turn/interrupt').length === 1 || child.killed(), 'the abandoned turn to stop');
      assert.equal((await reader.next()).done, true);
    } else {
      child.exit(1);
      const seen: AgentProviderOutput[] = [];
      await settleWithin(assert.rejects((async () => {
        for await (const output of readProviderOutputs(outputs)) seen.push(output);
      })()), 'the disconnected turn to fail');
      assert.ok(!seen.some((output) => output.kind === 'event' && output.event.type === 'turn.completed'));
    }
    await settleWithin(session.close({ reason: 'other' }), 'close after losing the reader or process');
    assert.equal(peer.writes('turn/start').length, 1);
    assert.equal(peer.receipts('thread/read').length, 0);
    peer.assertClosed();
  });
}

// ------------------------------------------------------------------------------------------------
//                Restoration and driver choices
// ------------------------------------------------------------------------------------------------

for (const restoration of ['confirmed', 'delayed', 'wrong model', 'wrong effort']) {
  test(`only a matching restoration can precede fresh observations (${restoration})`, async (t) => {
    const confirmed = restoration === 'confirmed';
    const restoring = hold(t);
    const plan = { ...selected, reasoningEffort: 'medium' };
    const returned = (threadId: string) => ({ method: 'thread/settings/updated', params: { threadId, threadSettings: {
      model: 'gpt-6-luna', effort: null, modelProvider: 'openai', collaborationMode: mode('default', 'gpt-6-luna', null),
    } } });
    const { session, peer, child } = await ordinary(t, {
      reads: {
        'collaborationMode/list': () => ({ result: { data: [PLAN_PRESET, DEFAULT_PRESET] } }),
        'thread/settings/update': () => ({ after: restoring.promise, result: {} }),
      },
      turn: ({ count, threadId }) => ({ beforeReceipt: [
        count === 1 ? settings(threadId, plan) : confirmed ? settings(threadId) : returned(threadId),
      ] }),
    });
    const outputs = submit(session, { interactionMode: 'plan' });
    await waitUntil(() => peer.writes('thread/settings/update').length === 1, 'the return from plan mode');
    const threadId = session.binding.conversationId;
    const early = returned(threadId);
    if (restoration === 'wrong model') early.params.threadSettings.model = 'gpt-6-sol';
    if (restoration === 'wrong effort') early.params.threadSettings.collaborationMode.settings.reasoning_effort = 'high';
    child.push(restoration === 'delayed' ? settings(threadId, different) : early);
    restoring.resolve();
    const selection = report(await outputs);
    assert.equal(selection.kind, 'reported');
    assert.deepEqual(selection.observed, plan);
    assert.deepEqual(selection.requested, { model: 'gpt-6-luna', reasoningEffort: 'medium' });
    const next = await submit(session, second);
    if (!confirmed) return unavailable(next, 'ambiguous_turn');
    const fresh = report(next);
    assert.equal(fresh.kind, 'reported');
    assert.deepEqual(fresh.observed, selected);
  });
}

test('leaving a raw plan reader still fences a delayed restore on the next turn', async (t) => {
  const end = hold(t);
  const { session, peer } = await approvedSession(t, {
    reads: { 'collaborationMode/list': () => ({ result: { data: [
      { ...PLAN_PRESET, reasoning_effort: 'low' }, DEFAULT_PRESET,
    ] } }) },
    turn: ({ count, threadId }) => count === 1
      ? { beforeReceipt: [settings(threadId)], terminalAfter: end.promise }
      : { beforeReceipt: [{ method: 'thread/settings/updated', params: { threadId, threadSettings: {
        ...settings(threadId).params.threadSettings, collaborationMode: mode('default', requested.model, requested.reasoningEffort),
      } } }] },
  });
  const { outputs } = session.startTurn({ ...task, interactionMode: 'plan' });
  await readEventsUntil(outputs, (event) => event.type === 'turn.started', 'the plan turn');
  await providerOutputIterator(outputs).return?.();
  await waitUntil(() => peer.receipts('thread/settings/update').length === 1, 'the abandoned plan return');
  unavailable(await submit(session, second), 'ambiguous_turn');
});

test('an account notification after dispatch invalidates admission without erasing the native selection', async (t) => {
  const { session, peer } = await approvedSession(t, { turn: ({ threadId }) => ({
    beforeReceipt: [settings(threadId), { method: 'account/updated', params: { authMode: 'chatgpt', planType: 'plus' } }],
  }) });
  const selection = report(await submit(session));
  assert.equal(selection.kind, 'reported');
  assert.equal(selection.admission, 'invalidated');
  assert.deepEqual(selection.observed, selected);
  assert.equal(peer.writes('turn/start').length, 1);
});

test('a verified fork reports its own checked session and turn independently of the source', async (t) => {
  const { session, input, approve, adapter } = await approvedSession(t, {
    turn: ({ threadId }) => ({ beforeReceipt: [settings(threadId)] }),
  });
  const initial = report(await submit(session));
  assert.equal(initial.kind, 'reported');
  await session.close({ reason: 'other' });
  const { branching } = adapter;
  assert.equal(branching.kind, 'through_turn');
  const child = await branching.branchSession({
    ...(await approve('fork')).input, source: {
      sessionId: input.sessionId, binding: session.binding,
      throughTurn: { turnId: task.turnId, historyAnchor: parseAgentProviderHistoryAnchor(initial.turnId) },
    },
  });
  const fork = report(await submit(child, second));
  assert.equal(fork.kind, 'reported');
  assert.equal(fork.admission, 'checked_before_send');
  assert.equal(fork.threadId, child.binding.conversationId);
  assert.notEqual(fork.threadId, initial.threadId);
  assert.notEqual(fork.turnId, initial.turnId);
});

test('explicit opt-out retains the native terminal attachment and sends no optional read', async (t) => {
  const { session, peer } = await ordinary(t, {}, false);
  const outputs = await submit(session);
  assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
    ? [output.evidence?.source] : []), ['turn/completed']);
  assert.equal(peer.writes('thread/read').length, 0);
});

test('only driver options select evidence and verified sessions cannot disable it', async () => {
  assert.equal(CODEX_VERIFICATION_VERSION, 1);
  // @ts-expect-error JavaScript callers cannot pass a truthy option in place of a Boolean.
  assert.throws(() => createCodexProviderDriver({ turnSelectionEvidence: 'true' }), TypeError);
  assert.throws(() => createVerifiedCodexProvider({
    readApproval: () => null, readAuthority: () => 'revision', turnSelectionEvidence: false,
  }), TypeError);
  const peer = createVerificationPeer();
  await assert.rejects(createSeamsInstance({ configuration: { turnSelectionEvidence: true }, codex: peer.codex }),
    { code: 'invalid_instance_configuration' });
  assert.equal(peer.processes.length, 0);
});

test('a competing native turn makes ordinary selection evidence ambiguous', async (t) => {
  const { session, child } = await ordinary(t, { turn: ({ threadId }) => ({ beforeReceipt: [settings(threadId)] }) });
  child.push(turnStarted(session.binding.conversationId, 'old'));
  unavailable(await submit(session), 'ambiguous_turn');
});

test('a verified start cannot steer an already running turn and must wait for its own terminal', async (t) => {
  const run = await approvedSession(t, { turn: ({ threadId }) => ({ beforeReceipt: [settings(threadId)] }) });
  const thread = run.session.binding.conversationId;
  run.process().push(turnStarted(thread, 'old'));
  run.process().push(settings(thread, different));
  run.process().push(turnCompleted('child', 'old'));
  await assertUnsent(run);
  run.process().push(turnCompleted(thread, 'old'));
  assert.equal(report(await submit(run.session)).kind, 'reported');
  assert.equal(run.peer.writes('turn/start').length, 1);
});

for (const field of ['model', 'effort']) {
  test(`collaboration ${field} cannot contradict the co-reported settings`, async (t) => {
    const { session } = await approvedSession(t, { turn: ({ threadId }) => {
      const collaborationMode = mode('default', field === 'model' ? 'other' : requested.model, field === 'effort' ? 'high' : 'low');
      const update = settings(threadId);
      return { beforeReceipt: [{ ...update, params: { threadId, threadSettings: { ...update.params.threadSettings, collaborationMode } } }] };
    } });
    assert.equal(report(await submit(session)).kind, 'conflict');
  });
}
