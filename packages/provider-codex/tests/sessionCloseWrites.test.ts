// ------------------------------------------------------------------------------------------------
//                sessionCloseWrites.test.ts - Once a close begins only its own interrupt and restore are written, each settled from Codex's answer - Dependencies: closeHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseAgentApprovalOptionId, parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId, type AgentEvent,
} from '@agen-ai/agent-protocol';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexJsonObject } from '../src/node/protocol.js';
import { closeHarness, neverAccepted, THREAD, TURN, type CloseCodex } from './support/closeHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';

const compaction = (codex: CloseCodex, expectedRevision = 1) => {
  assert.equal(codex.session.operations.kind, 'supported');
  return Promise.resolve(codex.session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('compaction'), operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision, values: [] },
    observationTurnId: parseAgentTurnId('compaction'),
  })).then(() => 'applied', (error: Error) => error.message);
};
const events = (codex: CloseCodex, name: string, mode: 'default' | 'plan' = 'default') => {
  const seen: string[] = [];
  const execution = codex.start(name, mode);
  const reading = (async () => {
    for await (const output of execution.outputs) {
      if (output.kind === 'event') seen.push(output.event.type === 'runtime.warning' ? (output.event.payload as { code: string }).code : output.event.type);
    }
  })().catch(() => undefined);
  return { seen, reading, execution };
};

test('a close after a discarded process reports a moved setting whose found value is unknown', async (t) => {
  const codex = await closeHarness(t, { initialApproval: 'never', exitAtModes: true });
  await applySelection(codex.session, 'approval_policy', 'on-request');
  assert.equal(await settleWithin(codex.settled(codex.start('move').outputs), 'the first turn'), 'completed');
  assert.equal(await settleWithin(codex.settled(codex.start('discard', 'plan').outputs), 'the failed turn'), 'CodexAppServerProcessTransportError');
  await settleWithin(codex.session.close({ reason: 'other' }), 'close');
  assert.deepEqual(codex.reports(), { notRestored: 1, notApplied: 0 });
});

test('a diagnostic observer re-entering the close joins it, and each report is made once', async (t) => {
  let again: Promise<unknown> | unknown = undefined;
  const codex = await closeHarness(t, { exitAtModes: true, onDiagnostic(reason) {
    // The close now restores through a process of its own; the selection no request carried is still reported.
    if (reason === 'codex_settings_not_applied' && again === undefined) again = codex.session.close({ reason: 'other' });
  } });
  await neverAccepted(codex);
  await applySelection(codex.session, 'model', 'gpt-6-luna');
  assert.equal(await settleWithin(codex.settled(codex.start('discard', 'plan').outputs), 'the failed turn'), 'CodexAppServerProcessTransportError');
  await settleWithin(codex.session.close({ reason: 'other' }), 'close');
  assert.notEqual(again, undefined, 'the observer re-entered the close');
  await settleWithin(Promise.resolve(again), 'the re-entered close');
  assert.deepEqual(codex.reports(), { notRestored: 0, notApplied: 1 });
});

test('a steer queued on a running turn never reaches Codex once the close begins', async (t) => {
  const codex = await closeHarness(t, { running: { endFirst: true, replyDelayMs: 40 } });
  await applySelection(codex.session, 'approval_policy', 'never');
  const { seen, reading, execution } = events(codex, 'steered', 'plan');
  await waitUntil(() => seen.includes('turn.started'), 'the running turn');
  assert.equal(codex.session.steering.kind, 'supported');
  const cutoff = codex.sent.length;
  const steering = codex.session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Steer.' }] });
  await settleWithin(codex.session.close({ reason: 'other' }), 'close');
  assert.equal((await settleWithin(steering, 'the abandoned steer')).status, 'rejected');
  await settleWithin(reading, 'the output');
  assert.deepEqual(codex.sent.slice(cutoff).map(({ method }) => method), ['turn/interrupt', 'thread/settings/update']);
});

for (const acknowledgedFirst of [true, false]) {
  test(`a plan return already written settles from its answer ${acknowledgedFirst ? 'before' : 'during'} the close: one mode write, no warning`, async (t) => {
    const codex = await closeHarness(t, { running: { endFirst: true }, holdPlanReturn: true });
    await applySelection(codex.session, 'approval_policy', 'never');
    const { seen, reading } = events(codex, 'ending-plan', 'plan');
    await waitUntil(() => seen.includes('turn.started'), 'the native turn');
    codex.finishTurn();
    const acknowledge = await settleWithin(codex.returning, 'the plan return');
    if (acknowledgedFirst) { acknowledge(); await settleWithin(reading, 'the reader'); }
    const closing = codex.session.close({ reason: 'other' });
    if (!acknowledgedFirst) acknowledge();
    await settleWithin(closing, 'close');
    await settleWithin(reading, 'the output');
    const updates = codex.sent.filter(({ method }) => method === 'thread/settings/update');
    assert.deepEqual({ updates: updates.map(({ params }) => [params.approvalPolicy, (params.collaborationMode as CodexJsonObject | undefined)?.mode]),
      warned: seen.includes('codex_plan_mode_not_restored') }, { updates: [[undefined, 'default'], ['on-request', undefined]], warned: false });
  });
}

test("a plan return Codex refuses during the close leaves the mode to the close's restore, with no warning from the turn", async (t) => {
  const codex = await closeHarness(t, { running: { endFirst: true }, holdPlanReturn: true });
  await applySelection(codex.session, 'approval_policy', 'never');
  const { seen, reading } = events(codex, 'refused-plan', 'plan');
  await waitUntil(() => seen.includes('turn.started'), 'the native turn');
  codex.finishTurn();
  const answer = await settleWithin(codex.returning, 'the plan return');
  const closing = codex.session.close({ reason: 'other' });
  answer(true);
  await settleWithin(closing, 'close');
  await settleWithin(reading, 'the output');
  const updates = codex.sent.filter(({ method }) => method === 'thread/settings/update');
  assert.deepEqual({ updates: updates.map(({ params }) => [params.approvalPolicy, (params.collaborationMode as CodexJsonObject | undefined)?.mode]),
    warned: seen.includes('codex_plan_mode_not_restored'), reports: codex.reports() },
  { updates: [[undefined, 'default'], ['on-request', 'default']], warned: false, reports: { notRestored: 0, notApplied: 0 } });
});

test("the close's restore needs no reader: Codex's end of a turn whose output nobody reads still reaches it", async (t) => {
  // Held far beyond load: the close never needs its deadline here.
  const codex = await closeHarness(t, { running: { endFirst: true }, unreadBacklog: true, requestTimeoutMs: 10_000 });
  await applySelection(codex.session, 'approval_policy', 'never');
  const outputs = codex.start('unread').outputs[Symbol.asyncIterator]();
  // The reader takes output until the turn starts, then stops, as an application stuck in its callback does.
  for (;;) {
    const { value, done } = await settleWithin(outputs.next(), 'the next output');
    if (done || (value.kind === 'event' && value.event.type === 'turn.started')) break;
  }
  await waitUntil(() => codex.approval() === 'never', 'Codex to take the policy');
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const cutoff = codex.sent.length;
  await settleWithin(codex.session.close({ reason: 'other' }), 'close', 20_000);
  assert.deepEqual({ after: codex.sent.slice(cutoff).map(({ method, params }) => [method, params.turnId ?? params.approvalPolicy]),
    thread: codex.approval(), reports: codex.reports() },
  { after: [['turn/interrupt', TURN.id], ['thread/settings/update', 'on-request']], thread: 'on-request', reports: { notRestored: 0, notApplied: 0 } });
});

test('a Codex that ignores its shutdown holds the close no longer than its deadline, and its grace still runs whole', async (t) => {
  // A grace past the deadline: the close returns while it runs.
  const codex = await closeHarness(t, { ignoresShutdown: true, requestTimeoutMs: 300, terminationGracePeriodMs: 1_000 });
  await neverAccepted(codex);
  const began = performance.now();
  await settleWithin(codex.session.close({ reason: 'other' }), 'close', 30_000);
  const elapsed = performance.now() - began;
  const atReturn = { signals: [...codex.signals], killed: codex.killed() };
  await waitUntil(() => codex.killed().every(Boolean), 'Codex to be ended after its grace', 10_000);
  assert.deepEqual({ thread: codex.approval(), reports: codex.reports(), atReturn, after: codex.signals },
    { thread: 'on-request', reports: { notRestored: 0, notApplied: 0 }, atReturn: { signals: [], killed: [false] }, after: ['SIGTERM'] });
  assert.ok(elapsed < 300 + 700, `the close took ${Math.round(elapsed)} ms of its 300 ms deadline`);
});

test('a compaction running on a healthy process holds the session and ends before the close restores', async (t) => {
  const codex = await closeHarness(t, { compactionRuns: true });
  await neverAccepted(codex);
  const operation = compaction(codex);
  await waitUntil(() => codex.sent.some(({ method }) => method === 'thread/compact/start'), 'the compaction to start');
  assert.throws(() => codex.start('second'), /operation/u);
  const cutoff = codex.sent.length;
  await settleWithin(codex.session.close({ reason: 'other' }), 'close');
  await settleWithin(operation, 'the compaction');
  assert.deepEqual(codex.sent.slice(cutoff).map(({ method, params }) => [method, params.turnId ?? params.approvalPolicy]),
    [['turn/interrupt', 'native-compaction'], ['thread/settings/update', 'on-request']]);
});

test("a close's unanswered compaction interrupt has no departed application caller", async (t) => {
  const reasons: string[] = [];
  const codex = await closeHarness(t, { compactionRuns: true, holdInterrupt: true, requestTimeoutMs: 150,
    onDiagnostic: (reason) => reasons.push(reason) });
  await neverAccepted(codex);
  const operation = compaction(codex);
  await waitUntil(() => codex.sent.some(({ method }) => method === 'thread/compact/start'), 'the native compaction');
  await settleWithin(codex.session.close({ reason: 'shutdown' }), 'the session close');
  await settleWithin(operation, 'the compaction exit');
  assert.equal(codex.sent.filter(({ method }) => method === 'turn/interrupt').length, 1);
  assert.deepEqual(reasons.filter((reason) => reason.startsWith('codex_call_')), []);
});

test('an invocation outside the catalog is refused before a discarded process is replaced, so no selection reaches Codex', async (t) => {
  const codex = await closeHarness(t, { exitAtModes: true });
  assert.equal(await settleWithin(codex.settled(codex.start('discard', 'plan').outputs), 'the failed turn'), 'CodexAppServerProcessTransportError');
  await applySelection(codex.session, 'approval_policy', 'never');
  assert.match(await settleWithin(compaction(codex, 2), 'the refused invocation'), /outside the qualified catalog/u);
  assert.deepEqual(codex.sent.filter(({ generation }) => generation === 2), []);
});

test("Codex's answer to the close's restore counts even when it waits in unread output until the seal drains it", { timeout: 60_000 }, async (t) => {
  const codex = await closeHarness(t, { bufferCloseRestore: true, requestTimeoutMs: 20_000 });
  await neverAccepted(codex);
  await settleWithin(codex.session.close({ reason: 'other' }), 'close', 30_000);
  assert.deepEqual({ thread: codex.approval(), reports: codex.reports() }, { thread: 'on-request', reports: { notRestored: 0, notApplied: 0 } });
});

test("the application's answer to Codex's request is not written once the close began, even from inside the source check", async (t) => {
  let closeNow = false;
  let closing: Promise<unknown> | unknown = undefined;
  const codex = await closeHarness(t, { approval: true, authority() {
    if (closeNow && closing === undefined) closing = codex.session.close({ reason: 'other' });
    return 'fixed';
  } });
  const opened: AgentEvent[] = [];
  const execution = codex.start('approving');
  const reading = (async () => {
    for await (const output of execution.outputs) if (output.kind === 'event' && output.event.type === 'request.opened') opened.push(output.event);
  })().catch(() => undefined);
  await waitUntil(() => opened.length > 0, 'the approval request');
  const request = opened[0];
  assert.ok(request?.type === 'request.opened' && request.payload.request.requestKind === 'approval');
  closeNow = true;
  const answer = await execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: request.payload.request.requestId,
    disposition: 'selected', optionId: parseAgentApprovalOptionId('acceptForSession') } }).then(({ status }) => status, (error: Error) => error.message);
  await settleWithin(Promise.resolve(closing), 'close');
  await settleWithin(reading, 'the output');
  assert.deepEqual({ answer, granted: codex.replies.filter((reply) => JSON.stringify(reply).includes('acceptForSession')) },
    { answer: 'Codex provider session is closed.', granted: [] });
});

test("a turn Codex named only in turn/started is the close's to end before its restore; one it never named is never taken as ended", async (t) => {
  const named = await closeHarness(t, { startWithoutId: 'notified' });
  await applySelection(named.session, 'approval_policy', 'never');
  const { seen, reading } = events(named, 'named-by-notification');
  await waitUntil(() => seen.includes('turn.started'), 'the turn to start');
  const cutoff = named.sent.length;
  await settleWithin(named.session.close({ reason: 'other' }), 'close');
  await settleWithin(reading, 'the turn');

  const silent = await closeHarness(t, { startWithoutId: 'silent' });
  await applySelection(silent.session, 'approval_policy', 'never');
  assert.notEqual(await settleWithin(silent.settled(silent.start('never-named').outputs), 'the turn'), 'completed');
  await settleWithin(silent.session.close({ reason: 'other' }), 'close');
  assert.deepEqual({
    named: named.sent.slice(cutoff).map(({ method, params }) => [method, params.turnId ?? params.approvalPolicy]),
    silent: { thread: silent.approval(), reports: silent.reports() },
  }, { named: [['turn/interrupt', TURN.id], ['thread/settings/update', 'on-request']], silent: { thread: 'never', reports: { notRestored: 1, notApplied: 0 } } });
  assert.equal(THREAD, 'thread-at-close');
});
