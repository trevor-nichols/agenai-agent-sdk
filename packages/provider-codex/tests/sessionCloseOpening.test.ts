// ------------------------------------------------------------------------------------------------
//                sessionCloseOpening.test.ts - A close while a process opens the thread, and what an opening's own answer settles - Dependencies: closeHarness
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import { closeHarness, neverAccepted, THREAD } from './support/closeHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { settleWithin } from './support/providerExecutionReader.js';

const settingKeys = (params: object) => Object.keys(params).filter((key) => !['cwd', 'threadId'].includes(key)).sort();

for (const due of [false, true]) {
  for (const stage of ['before spawn', 'initialize', 'config/read', 'thread/resume'] as const) {
    test(`a close ${stage === 'before spawn' ? 'before the replacement spawns' : `at the replacement's ${stage}`} ${due ? 'restores through it' : 'stops it'}; a resume first sent while closing carries no setting`, async (t) => {
      const codex = await closeHarness(t, stage === 'before spawn' ? {} : { holdReopenAt: stage });
      if (due) await neverAccepted(codex);
      await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
      const execution = codex.settled(codex.start('replacement').outputs);
      const release = stage === 'before spawn' ? undefined : await settleWithin(codex.reached, stage);
      const cutoff = codex.sent.length;
      const closing = codex.session.close({ reason: 'other' });
      release?.();
      await settleWithin(closing, 'close');
      assert.equal(await settleWithin(execution, 'the abandoned turn'), 'ProviderTurnNotStartedError');
      assert.ok(codex.killed().every(Boolean), 'close stops every process it owns');
      const after = codex.sent.slice(cutoff);
      if (stage === 'thread/resume') {
        // The resume went before the close: Codex holds the sandbox mode, which the close returns.
        assert.deepEqual(after.map(({ method }) => method), ['thread/settings/update']);
        assert.equal(after[0]?.params.permissions, ':read-only');
        if (due) assert.equal(after[0]?.params.approvalPolicy, 'on-request');
        assert.deepEqual(codex.reports(), { notRestored: 0, notApplied: 0 });
      } else if (!due) {
        assert.deepEqual({ after, reports: codex.reports() }, { after: [], reports: { notRestored: 0, notApplied: 1 } });
      } else {
        assert.deepEqual(after.map(({ method, params }) => ({ method, settings: settingKeys(params) })),
          [{ method: 'thread/resume', settings: [] }, { method: 'thread/settings/update', settings: ['approvalPolicy'] }]);
        assert.deepEqual({ thread: codex.approval(), reports: codex.reports() }, { thread: 'on-request', reports: { notRestored: 0, notApplied: 1 } });
      }
    });
  }
}

test('a close at the final source check before the resume writes nothing and reports the sandbox mode no request carried', async (t) => {
  let closing: Promise<unknown> | unknown = undefined;
  let cutoff = -1;
  const codex = await closeHarness(t, { beforeResume() {
    cutoff = codex.sent.length;
    closing = codex.session.close({ reason: 'other' });
  } });
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  assert.equal(await settleWithin(codex.settled(codex.start('replacement').outputs), 'the canceled turn'), 'ProviderTurnNotStartedError');
  assert.notEqual(cutoff, -1);
  await settleWithin(Promise.resolve(closing), 'close');
  assert.deepEqual({ after: codex.sent.slice(cutoff), reports: codex.reports(), killed: codex.killed() },
    { after: [], reports: { notRestored: 0, notApplied: 1 }, killed: [true, true] });
});

test('a close during a reopen spends one deadline: the replacement, the restore and every wait fit the request limit', async (t) => {
  const codex = await closeHarness(t, { holdReopenAt: 'initialize', requestTimeoutMs: 200, reopenDelayMs: 130 });
  await neverAccepted(codex);
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  const execution = codex.settled(codex.start('replacement').outputs);
  const release = await settleWithin(codex.reached, 'the replacement initialize');
  const began = performance.now();
  const closing = codex.session.close({ reason: 'other' });
  release();
  await settleWithin(closing, 'close');
  assert.equal(await settleWithin(execution, 'the abandoned turn'), 'ProviderTurnNotStartedError');
  assert.ok(codex.killed().every(Boolean));
  assert.ok(performance.now() - began < 250, `the close took ${Math.round(performance.now() - began)} ms of its 200 ms deadline`);
  assert.deepEqual(codex.reports(), { notRestored: 1, notApplied: 1 });
});

for (const stage of ['initialize', 'config/read', 'thread/resume'] as const) {
  test(`a stop at the replacement's ${stage} lets the next turn reopen with the selection`, async (t) => {
    const codex = await closeHarness(t, { holdReopenAt: stage });
    await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
    const execution = codex.settled(codex.start('stopped').outputs);
    await settleWithin(codex.reached, stage);
    assert.equal(codex.session.interruption.kind, 'supported');
    assert.deepEqual(await codex.session.interruption.interruptTurn({ turnId: parseAgentTurnId('stopped'), reason: 'user_requested' }), { status: 'canceled' });
    assert.equal(await settleWithin(execution, 'the stopped turn'), 'ProviderTurnNotStartedError');
    const cutoff = codex.sent.length;
    assert.equal(await settleWithin(codex.settled(codex.start('next').outputs), 'the next turn'), 'completed');
    assert.deepEqual(codex.sent.slice(cutoff).map((row) => [row.method, row.params.sandbox]), [['thread/resume', 'danger-full-access'], ['turn/start', undefined]]);
    await settleWithin(codex.session.close({ reason: 'other' }), 'close');
    assert.deepEqual(codex.killed(), [true, true, true]);
  });
}

test("a close takes over the replacement a compaction started after a discard, and restores through it", async (t) => {
  const codex = await closeHarness(t, { exitAtModes: true, holdReopenAt: 'initialize' });
  await neverAccepted(codex);
  assert.equal(await settleWithin(codex.settled(codex.start('discard', 'plan').outputs), 'the failed turn'), 'CodexAppServerProcessTransportError');
  assert.equal(codex.session.operations.kind, 'supported');
  const operation = Promise.resolve(codex.session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('close-reopen'), operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('close-reopen'),
  })).then(() => 'applied', () => 'abandoned');
  const release = await settleWithin(codex.reached, "the operation's replacement initialize");
  const cutoff = codex.sent.length;
  const closing = codex.session.close({ reason: 'other' });
  release();
  await settleWithin(closing, 'close');
  assert.deepEqual({ operation: await settleWithin(operation, 'the abandoned operation'), after: codex.sent.slice(cutoff).map(({ method }) => method),
    thread: codex.approval(), killed: codex.killed()[1], reports: codex.reports() },
  { operation: 'abandoned', after: ['thread/resume', 'thread/settings/update'], thread: 'on-request', killed: true, reports: { notRestored: 0, notApplied: 0 } });
});

test('a reopen whose final source check fails sends no resume, and the sandbox mode it never carried is reported not applied', async (t) => {
  let changed = false;
  const codex = await closeHarness(t, { beforeResume() { changed = true; }, authority: () => changed ? 'changed' : 'fixed' });
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  assert.notEqual(await settleWithin(codex.settled(codex.start('rejected').outputs), 'the failed reopen'), 'completed');
  await settleWithin(codex.session.close({ reason: 'other' }), 'close');
  assert.deepEqual({ resumes: codex.sent.filter(({ generation, method }) => generation === 2 && method === 'thread/resume').length, reports: codex.reports() },
    { resumes: 0, reports: { notRestored: 0, notApplied: 1 } });
});

test("Codex's answer settles a resume, so a step failing after it leaves the sandbox mode as Codex took it, and the close reaches the thread again to judge it by Codex's answer", async (t) => {
  let resumed = false;
  const codex = await closeHarness(t, { authority: () => resumed ? 'changed' : 'fixed' });
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  const failing = codex.settled(codex.start('environment-fails').outputs);
  const watch = setInterval(() => { resumed ||= codex.sent.some(({ generation, method }) => generation === 2 && method === 'thread/resume'); }, 1);
  t.after(() => clearInterval(watch));
  assert.notEqual(await settleWithin(failing, 'the failed replacement'), 'completed');
  clearInterval(watch);
  resumed = false;
  const cutoff = codex.sent.length;
  await settleWithin(codex.session.close({ reason: 'other' }), 'close');
  assert.deepEqual({ resume: codex.sent.find(({ generation, method }) => generation === 2 && method === 'thread/resume')?.params.sandbox,
    reports: codex.reports(), after: codex.sent.slice(cutoff).map(({ generation, method, params }) => [generation, method, Object.keys(params).sort()]) },
  // The close's own process resumes the thread with its routing alone; Codex then reports the profile the session found.
  { resume: 'danger-full-access', reports: { notRestored: 0, notApplied: 0 }, after: [[3, 'thread/resume', ['cwd', 'threadId']]] });
});

test('a close after the replacement reached the thread abandons the queued turn and returns the sandbox mode Codex took', async (t) => {
  const codex = await closeHarness(t, { holdReplacementModes: true });
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  const execution = codex.settled(codex.start('replacement', 'plan').outputs);
  await settleWithin(codex.modesReady, 'the replacement to reach the thread and prepare the turn');
  const cutoff = codex.sent.length;
  await settleWithin(codex.session.close({ reason: 'other' }), 'close');
  assert.equal(await settleWithin(execution, 'the abandoned turn'), 'ProviderTurnNotStartedError');
  assert.deepEqual({ after: codex.sent.slice(cutoff).map(({ method, params }) => ({ method, params })), reports: codex.reports(), killed: codex.killed() },
    { after: [{ method: 'thread/settings/update', params: { threadId: THREAD, permissions: ':read-only' } }], reports: { notRestored: 0, notApplied: 0 }, killed: [true, true] });
});
