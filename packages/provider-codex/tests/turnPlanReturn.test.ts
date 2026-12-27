// ------------------------------------------------------------------------------------------------
//                turnPlanReturn.test.ts - When Codex's thread leaves the plan a turn sent, and when it stays - Dependencies: turnPlanCodex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { report, unavailable } from './support/selectionTurn.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { approvedSession, submit } from './support/verifiedSession.js';
import { codexSessionInput } from './support/codexHarness.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { providerOutputIterator, readEventsUntil, readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import {
  DEFAULT_PRESET,
  MODEL,
  mode,
  openSession,
  PLAN_PRESET,
  planCodex,
  resumeSession,
  returnedModes,
  runTurnEndings,
  sentModes,
  startPlanTurn,
  THREAD,
  UNKNOWN_UPDATE,
} from './support/turnPlanCodex.js';

// ------------------------------------------------------------------------------------------------
//                A Plan Turn Nobody Read To Its End
// ------------------------------------------------------------------------------------------------

test("a plan turn whose reader left before its end returns Codex's thread then, without waiting for the close", async (t) => {
  // The runtime retires a session whose turn was left unread, so only the provider's own session outlives it.
  const codex = planCodex();
  const harness = await materializeProbedCodexInstance({ session: () => codex });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('codex-plan-left'), onBindingCreated() {},
  });
  const execution = startPlanTurn(session, 0, 'plan');
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the plan turn to start');
  await settleWithin(Promise.resolve(providerOutputIterator(execution.outputs).return?.()), 'the reader to leave');
  await waitUntil(() => returnedModes(codex).length > 0, 'the native restore after reader return');
  assert.deepEqual(returnedModes(codex), [mode('default', MODEL, null)]);
  assert.equal(codex.killed(), false);
  await settleWithin(session.close({ reason: 'other' }), 'the session to close');
  assert.deepEqual(returnedModes(codex), [mode('default', MODEL, null)]);
});

test('a plan turn no one read to its end returns Codex\'s thread when the session closes, before Codex closes', async (t) => {
  const codex = planCodex();
  const session = await openSession(t, codex);
  const execution = startPlanTurn(session, 0, 'plan');
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the plan turn to start');
  await settleWithin(session.close({ reason: 'other' }), 'the session to close');
  assert.deepEqual(returnedModes(codex), [mode('default', MODEL, null)]);
  const closedAt = codex.sentMessages.length;
  assert.equal(codex.killed(), true);
  await providerOutputIterator(execution.outputs).return?.();
  assert.equal(codex.sentMessages.length, closedAt);
});

// ------------------------------------------------------------------------------------------------
//                When Codex Does Not Return the Thread
// ------------------------------------------------------------------------------------------------

test('when Codex does not take the mode back at the plan turn\'s end, the turn says so and the next default turn sends it', async (t) => {
  for (const [name, settingsUpdate] of [
    ['Codex does not know thread/settings/update', UNKNOWN_UPDATE],
    ['Codex refuses the update', { code: -32602, message: 'Invalid params: the thread settings are locked.' }],
  ] as const) {
    await t.test(name, async (child) => {
      const codex = planCodex({ settingsUpdate });
      const { failures, endings } = await runTurnEndings(await openSession(child, codex), ['plan', 'default', 'default']);
      assert.deepEqual(failures, []);
      assert.deepEqual(endings, [['codex_plan_mode_not_restored', 'turn.completed'], ['turn.completed'], ['turn.completed']]);
      assert.deepEqual(sentModes(codex), [mode('plan', MODEL, 'medium'), mode('default', MODEL, null), 'nothing']);
      assert.deepEqual(returnedModes(codex), [mode('default', MODEL, null)]);
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                What The Plan Turn's End Released
// ------------------------------------------------------------------------------------------------

/** An item Codex starts and never completes, so the turn's end closes it. */
const PLAN_NOTE = { method: 'item/started', params: { threadId: THREAD, turnId: 'turn-1',
  item: { type: 'agentMessage', id: 'plan-note', text: '', phase: 'commentary' } } } as const;

test("a plan turn's end publishes the items it closes before Codex answers the thread's return from plan mode", async (t) => {
  const order: string[] = [];
  const closed = Promise.withResolvers<void>();
  const codex = planCodex({ firstTurn: [PLAN_NOTE], settingsUpdateAnswer: async () => {
    await Promise.race([closed.promise, new Promise((resolve) => setTimeout(resolve, 500))]);
    order.push('plan return answered');
  } });
  const session = await openSession(t, codex);
  const read = async () => {
    for await (const output of readProviderOutputs(startPlanTurn(session, 0, 'plan').outputs)) {
      if (output.kind !== 'event') continue;
      if (output.event.type === 'item.completed') {
        order.push(`${output.event.type} ${output.event.payload.status}`);
        closed.resolve();
      }
      if (output.event.type === 'turn.completed') order.push(output.event.type);
    }
  };
  await settleWithin(read(), 'the plan turn to end');
  assert.deepEqual(order, ['item.completed failed', 'plan return answered', 'turn.completed']);
});

test("a plan turn whose reader leaves among the items its end closed still returns Codex's thread then", async (t) => {
  const codex = planCodex({ firstTurn: [PLAN_NOTE] });
  const harness = await materializeProbedCodexInstance({ session: () => codex });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('codex-plan-left-at-end'), onBindingCreated() {},
  });
  const execution = startPlanTurn(session, 0, 'plan');
  await readEventsUntil(execution.outputs, (event) => event.type === 'item.completed', 'the plan turn\'s end to close its item');
  await settleWithin(Promise.resolve(providerOutputIterator(execution.outputs).return?.()), 'the reader to leave');
  await waitUntil(() => returnedModes(codex).length > 0, 'the native restore after reader return');
  assert.deepEqual(returnedModes(codex), [mode('default', MODEL, null)]);
});

test("a mode Codex never named the thread's model for cannot be sent back, so the plan turn's end says the plan stays", async (t) => {
  const codex = planCodex({ resumed: {}, list: { result: { data: [{ ...PLAN_PRESET, model: 'gpt-6-astra' }, DEFAULT_PRESET] } } });
  const { failures, endings } = await runTurnEndings(await resumeSession(t, codex), ['plan']);
  assert.deepEqual(failures, []);
  assert.deepEqual(endings, [['codex_plan_mode_not_restored', 'turn.completed']]);
  assert.deepEqual(sentModes(codex), [mode('plan', 'gpt-6-astra', 'medium')]);
  assert.deepEqual(returnedModes(codex), []);
});

test('a pending plan restore can obscure selection without losing the next named turn', async (t) => {
  const restored = { modelProvider: 'openai', model: 'gpt-5.6-luna', effort: 'low' };
  const collaborationMode = mode('default', restored.model, restored.effort);
  const run = await approvedSession(t, {
    reads: {
      'collaborationMode/list': () => ({ result: { data: [{ ...PLAN_PRESET, reasoning_effort: 'low' }, DEFAULT_PRESET] } }),
      'turn/start': ({ count }) => count === 2 ? { result: { turn: { id: 'next', status: 'inProgress', items: [] } } } : undefined,
    },
    turn: ({ threadId }) => ({ beforeReceipt: [
      { method: 'thread/settings/updated', params: { threadId, threadSettings: restored } },
    ] }),
  });
  await submit(run.session, { interactionMode: 'plan' });
  assert.deepEqual(run.peer.writes('thread/settings/update')[0]?.params?.collaborationMode, collaborationMode);
  const next = submit(run.session, { turnId: parseAgentTurnId('after-plan') });
  await waitUntil(() => run.peer.receipts('turn/start').length === 2, 'the named turn receipt');
  const threadId = run.session.binding.conversationId;
  run.process().push({ method: 'thread/settings/updated', params: { threadId, threadSettings: {
    ...restored, collaborationMode,
  } } });
  run.process().push({ method: 'thread/status/changed', params: { threadId, status: { type: 'active', activeFlags: [] } } });
  run.process().push(turnStarted(threadId, 'next'));
  run.process().push(turnCompleted(threadId, 'next'));
  unavailable(await next, 'ambiguous_turn');
  const following = await submit(run.session, { turnId: parseAgentTurnId('following') });
  assert.equal(report(following).kind, 'reported');
  assert.equal(run.peer.writes('turn/start').length, 3);
});

for (const resolution of ['refused', 'confirmed', 'pending']) {
  test(`overlapping plan restores release evidence when both settle (${resolution})`, async (t) => {
    const pair = { modelProvider: 'openai', model: 'gpt-5.6-luna', effort: 'low' };
    const run = await approvedSession(t, {
      reads: {
        'collaborationMode/list': () => ({ result: { data: [{ ...PLAN_PRESET, reasoning_effort: 'low' }, DEFAULT_PRESET] } }),
        'thread/settings/update': ({ count }) => count === 2 && resolution === 'refused'
          ? { error: { code: -32602, message: 'Refused' } } : { result: {} },
      },
      turn: ({ threadId }) => ({ beforeReceipt: [
        { method: 'thread/settings/updated', params: { threadId, threadSettings: pair } },
      ] }),
    });
    await submit(run.session, { interactionMode: 'plan' });
    unavailable(await submit(run.session, { interactionMode: 'plan', turnId: parseAgentTurnId('second-plan') }), 'ambiguous_turn');
    assert.equal(run.peer.writes('thread/settings/update').length, 2);
    const threadId = run.session.binding.conversationId;
    const confirm = () => run.process().push({ method: 'thread/settings/updated', params: {
      threadId, threadSettings: { ...pair, collaborationMode: mode('default', pair.model, pair.effort) },
    } });
    confirm();
    if (resolution === 'confirmed') confirm();
    const following = await submit(run.session, { turnId: parseAgentTurnId('following') });
    if (resolution === 'pending') unavailable(following, 'ambiguous_turn');
    else assert.equal(report(following).kind, 'reported');
  });
}
