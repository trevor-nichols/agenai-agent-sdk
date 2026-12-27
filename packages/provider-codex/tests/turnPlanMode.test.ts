// ------------------------------------------------------------------------------------------------
//                turnPlanMode.test.ts - Codex's own plan preset is the plan interaction mode, and only what it changed is restored - Dependencies: turnPlanCodex
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';

import { approvedSession, submit } from './support/verifiedSession.js';
import { codexSessionInput } from './support/codexHarness.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { providerOutputIterator, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import {
  BUILT_IN,
  branchSession,
  DEFAULT_PRESET,
  listsAndTurns,
  MODEL,
  mode,
  openSession,
  PLAN_PRESET,
  planCodex,
  requests,
  resumeSession,
  returnedModes,
  runTurns,
  sentModes,
  THREAD,
  UNKNOWN_LIST,
} from './support/turnPlanCodex.js';

const unsupported = (message: string) => ({ category: 'invalid_request', code: 'codex_plan_mode_unsupported', message, recovery: { kind: 'none' } });
const agentError = (failure: unknown) => (failure as { agentError?: unknown } | undefined)?.agentError;

// ------------------------------------------------------------------------------------------------
//                Plan Turns
// ------------------------------------------------------------------------------------------------

test("a plan turn sends Codex's own plan preset, and its end returns Codex's thread to the mode found before it", async (t) => {
  const codex = planCodex();
  const session = await openSession(t, codex);
  assert.deepEqual(await runTurns(session, ['default', 'plan', 'plan', 'default', 'default', 'plan', 'default']), []);
  const plan = mode('plan', MODEL, 'medium');
  assert.deepEqual(sentModes(codex), ['nothing', plan, plan, 'nothing', 'nothing', plan, 'nothing']);
  // A thread no one set a mode on reports null instructions; once a mode is written Codex reports its text.
  assert.deepEqual(returnedModes(codex), [mode('default', MODEL, null), mode('default', MODEL, null), mode('default', MODEL, null, BUILT_IN)]);
  assert.deepEqual(listsAndTurns(codex), ['turn/start', 'collaborationMode/list', 'turn/start', 'thread/settings/update', 'turn/start',
    'thread/settings/update', 'turn/start', 'turn/start', 'turn/start', 'thread/settings/update', 'turn/start']);
});

test("a preset's model and effort replace the turn's own, and a field the preset leaves null keeps the turn's", async (t) => {
  for (const [name, preset, planned] of [
    ['the preset names a model and no effort', { ...PLAN_PRESET, model: 'gpt-6-astra', reasoning_effort: null }, mode('plan', 'gpt-6-astra', 'high')],
    ['the preset names an effort and no model', PLAN_PRESET, mode('plan', 'gpt-6-sol', 'medium')],
  ] as const) {
    await t.test(name, async (child) => {
      const codex = planCodex({ list: { result: { data: [preset, DEFAULT_PRESET] } } });
      const session = await openSession(child, codex, codexTestConfiguration('codex-plan-configured', { model: 'gpt-6-sol', reasoning_effort: 'high' }));
      assert.deepEqual(await runTurns(session, ['plan', 'default']), []);
      assert.deepEqual(sentModes(codex), [planned, 'nothing']);
      assert.deepEqual(returnedModes(codex), [mode('default', 'gpt-6-sol', 'high')]);
      assert.deepEqual(requests(codex).flatMap((message) => message.method === 'turn/start' ? [[message.params?.model, message.params?.effort]] : []),
        [['gpt-6-sol', 'high'], ['gpt-6-sol', 'high']]);
    });
  }
});

test('the mode returned to is the one Codex reported before the plan, its own instructions included', async (t) => {
  await t.test('reported when the thread resumed', async (child) => {
    const codex = planCodex({ resumed: { model: MODEL, reasoningEffort: 'low', collaborationMode: mode('default', MODEL, 'low', 'Answer in French.') } });
    await runTurns(await resumeSession(child, codex), ['default', 'plan', 'default']);
    assert.deepEqual(sentModes(codex), ['nothing', mode('plan', MODEL, 'medium'), 'nothing']);
    assert.deepEqual(returnedModes(codex), [mode('default', MODEL, 'low', 'Answer in French.')]);
  });
  await t.test('reported for the session thread during the session', async (child) => {
    const report = (threadId: string, instructions: string) => ({ method: 'thread/settings/updated', params: { threadId, threadSettings: {
      collaborationMode: mode('default', MODEL, 'high', instructions), model: MODEL, effort: 'high',
    } } });
    const codex = planCodex({ firstTurn: [report(THREAD, 'Be brief.'), report('thread-subagent', 'Only search.')] });
    await runTurns(await openSession(child, codex), ['default', 'plan', 'default']);
    assert.deepEqual(sentModes(codex), ['nothing', mode('plan', MODEL, 'medium'), 'nothing']);
    assert.deepEqual(returnedModes(codex), [mode('default', MODEL, 'high', 'Be brief.')]);
  });
  await t.test('a plan mode the session did not send stays', async (child) => {
    const codex = planCodex({ resumed: { model: MODEL, reasoningEffort: 'medium', collaborationMode: mode('plan', MODEL, 'medium', BUILT_IN) } });
    const session = await resumeSession(child, codex);
    await runTurns(session, ['default', 'default']);
    await session.close({ reason: 'other' });
    assert.deepEqual(sentModes(codex), ['nothing', 'nothing']);
    assert.deepEqual(returnedModes(codex), []);
  });
  await t.test('a branch, which Codex forks in its default mode', async (child) => {
    const codex = planCodex();
    assert.deepEqual(await runTurns(await branchSession(child, codex), ['plan', 'default']), []);
    assert.deepEqual(sentModes(codex), [mode('plan', MODEL, 'medium'), 'nothing']);
    assert.deepEqual(returnedModes(codex), [mode('default', MODEL, null)]);
  });
});

test('a plan turn Codex refuses fails with the refusal, its preset is what was sent, and nothing returns', async (t) => {
  const codex = planCodex({ refusedTurn: 1 });
  const session = await openSession(t, codex);
  const failures = await runTurns(session, ['plan']);
  await session.close({ reason: 'other' });
  assert.equal(failures.length, 1);
  assert.deepEqual(sentModes(codex), [mode('plan', MODEL, 'medium')]);
  assert.deepEqual(returnedModes(codex), []);
});

// ------------------------------------------------------------------------------------------------
//                A Codex Without Plan Mode
// ------------------------------------------------------------------------------------------------

for (const reply of ['absent', 'unknown', 'refused']) {
  test(`verified non-start preserves only the SDK classification for a plan preset (${reply})`, async (t) => {
    const { session, peer } = await approvedSession(t, { reads: {
      'collaborationMode/list': () => reply === 'absent' ? { result: { data: [] } }
        : { error: { code: reply === 'unknown' ? -32601 : -32600, message: 'private-revision' } },
    } });
    await assert.rejects(submit(session, { interactionMode: 'plan' }), (error: unknown) => {
      assert.ok(error instanceof ProviderTurnNotStartedError);
      assert.equal(error.outcome, 'failed');
      if (reply === 'refused') assert.equal(agentError(error.cause), undefined);
      else assert.deepEqual(agentError(error.cause), unsupported(reply === 'absent'
        ? 'The running Codex offers no plan collaboration mode.' : 'The running Codex does not list collaboration modes.'));
      assert.doesNotMatch(String(error.cause), /private-revision/u);
      assert.equal((error.cause as Error).cause, undefined);
      return true;
    });
    assert.equal(peer.writes('turn/start').length, 0);
  });
}

test('a plan turn on a Codex without a plan preset fails definitively, and nothing is started', async (t) => {
  for (const [name, list, message] of [
    ['Codex lists no plan preset', { result: { data: [DEFAULT_PRESET] } }, 'The running Codex offers no plan collaboration mode.'],
    ['Codex does not know collaborationMode/list', { error: UNKNOWN_LIST }, 'The running Codex does not list collaboration modes.'],
  ] as const) {
    await t.test(name, async (child) => {
      const codex = planCodex({ list });
      const failures = await runTurns(await openSession(child, codex), ['plan']);
      assert.deepEqual(failures.map(agentError), [unsupported(message)]);
      assert.deepEqual(listsAndTurns(codex), ['collaborationMode/list']);
    });
  }
});

test('a plan turn with no model to send fails before turn/start, leaving its end and the close nothing to wait for', async (t) => {
  const codex = planCodex({ startedWithoutModel: true });
  const session = await openSession(t, codex);
  const failures = await runTurns(session, ['plan']);
  await settleWithin(session.close({ reason: 'other' }), 'the close');
  assert.deepEqual(failures.map((failure) => (failure as Error).message), ['codex_collaboration_mode_model_unknown']);
  assert.deepEqual(listsAndTurns(codex), ['collaborationMode/list']);
});

test('an ordinary refusal of collaborationMode/list is not read as a Codex without plan mode', async (t) => {
  const codex = planCodex({ list: { error: { code: -32600, message: 'Invalid request: the thread is not loaded.' } } });
  const failures = await runTurns(await openSession(t, codex), ['plan']);
  assert.equal(failures.length, 1);
  assert.notEqual((agentError(failures[0]) as { code?: string } | undefined)?.code, 'codex_plan_mode_unsupported');
  assert.deepEqual(listsAndTurns(codex), ['collaborationMode/list']);
});

// The provider's own execution, without the runtime's wrapper, which ends an aborted turn with the caller's reason.
test('a plan turn canceled while Codex lists its collaboration modes ends as a turn that never started', async (t) => {
  const codex = planCodex({ listUnanswered: true });
  const harness = await materializeProbedCodexInstance({ session: () => codex });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({
    sessionId, workingDirectory, configuration: codexTestConfiguration('codex-plan-canceled'), onBindingCreated() {},
  });
  t.after(() => session.close({ reason: 'other' }));
  const controller = new AbortController();
  const outcome = providerOutputIterator(session.startTurn({
    turnId: parseAgentTurnId('codex-plan-canceled-listing'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Plan it.' }], signal: controller.signal,
  }).outputs).next().then(() => 'an output', (error: unknown) => error);
  await waitUntil(() => listsAndTurns(codex).includes('collaborationMode/list'), 'the collaboration mode listing', 2_000);

  controller.abort();
  const ended = await settleWithin(outcome, 'the canceled plan turn', 1_000);

  assert.ok(ended instanceof ProviderTurnNotStartedError, String(ended));
  assert.deepEqual([ended.outcome, listsAndTurns(codex)], ['canceled', ['collaborationMode/list']]);
});
