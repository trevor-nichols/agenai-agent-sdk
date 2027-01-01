import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { controlReason } from '@agen-ai/provider-kit';

import { parseCodexControlReceipt } from '../src/index.js';
import { CODEX_FILE_CHANGE_TURN } from '../src/testing/fixtures/fileChangeTurn.js';
import { CODEX_RECORDED_RELEASES, type CodexRecordedRelease } from './support/codexReleases.js';
import { controls, pair, settings } from './support/controlledPeer.js';
import { providerOutputIterator, readEventsUntil, readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { acknowledgeTurn, completeTurn, ENTRY_POINTS, lifecyclePeer, methodOf, PUBLIC_WAIT_MS, startTurn } from './support/publicLifecycleHarness.js';
import { report } from './support/selectionTurn.js';
import { approvedSession, task } from './support/verifiedSession.js';

const CLOSE = { reason: 'other' } as const;
const DONE = { done: true, value: undefined };
const PROTECTED_ITEM_ID = 'test-value-0000';
const completedMessage = CODEX_FILE_CHANGE_TURN.afterApproval.find((frame) =>
  frame.method === 'item/completed' && frame.params.item.type === 'agentMessage');

async function turnAtPublicationWarning(t: TestContext, api: typeof ENTRY_POINTS[number], release: CodexRecordedRelease) {
  const peer = await lifecyclePeer(t, api, release, { extraSecretValues: [PROTECTED_ITEM_ID] });
  const session = await peer.open();
  peer.state.hook = (message, native) => {
    if (methodOf(message) !== 'turn/start') return false;
    acknowledgeTurn(message, native);
    assert.ok(completedMessage?.method === 'item/completed');
    native.push({ ...completedMessage, params: { ...completedMessage.params, item: { ...completedMessage.params.item, id: PROTECTED_ITEM_ID } } });
    completeTurn(native);
    return true;
  };
  const caller = new AbortController();
  const { outputs } = startTurn(session, caller.signal);
  await readEventsUntil(outputs, (event) => event.type === 'runtime.warning'
    && event.payload.code === 'codex_credential_optional_reference_omitted', 'the warning before assistant content');
  return { caller, session, outputs };
}

for (const release of CODEX_RECORDED_RELEASES) {
  for (const api of ENTRY_POINTS) {
    test(`${release} ${api} an idle plan reader returns while the native restore is held`, async (t) => {
      const peer = await lifecyclePeer(t, api, release);
      const session = await peer.open();
      const restore = Promise.withResolvers<() => void>();
      peer.state.hook = (message, native, _purpose, answer) => {
        if (methodOf(message) === 'turn/start') {
          acknowledgeTurn(message, native, true);
          return true;
        }
        if (methodOf(message) === 'thread/settings/update') {
          restore.resolve(answer);
          return true;
        }
        return false;
      };
      const caller = new AbortController();
      const { outputs } = startTurn(session, caller.signal, 'plan');
      const reader = providerOutputIterator(outputs);
      await readEventsUntil(outputs, (event) => event.type === 'request.opened', 'the native approval');
      const returned = reader.return!();
      const answer = await settleWithin(restore.promise, 'the native restore to reach Codex');
      try {
        assert.deepEqual(await settleWithin(returned, 'the idle reader to return before the restore reply', PUBLIC_WAIT_MS), DONE);
        if (api === 'raw') assert.deepEqual(await reader.next(), DONE);
      } finally {
        answer();
      }
      if (api === 'raw') {
        await waitUntil(() => peer.reports('thread/settings/update').length > 0, 'the detached restore receipt');
        assert.deepEqual(peer.reports('thread/settings/update'), ['codex_call_answered_after_wait']);
      }
      assert.deepEqual(await session.close(CLOSE), undefined);
      assert.equal(peer.writes('turn/interrupt').length, 1);
      assert.equal(peer.writes('thread/settings/update').length, 1);
    });

    test(`${release} ${api} abort after a publication warning ends the reader before its buffered content`, async (t) => {
      const { caller, session, outputs } = await turnAtPublicationWarning(t, api, release);
      caller.abort();
      await assert.rejects(providerOutputIterator(outputs).next(), { name: 'AbortError' });
      await session.close(CLOSE);
    });
  }

  test(`${release} raw reader retains the content behind its warning through session close`, async (t) => {
    const { session, outputs } = await turnAtPublicationWarning(t, 'raw', release);
    const reader = providerOutputIterator(outputs);
    await session.close(CLOSE);
    const content = await reader.next();
    assert.equal(content.done, false);
    assert.equal(content.value.kind === 'event' && content.value.event.type, 'content.delta');
    const tail = await readEventsUntil(outputs, (event) => event.type === 'turn.completed', 'the queued native terminal');
    assert.equal(tail.at(-1)?.type, 'turn.completed');
    assert.deepEqual(await reader.next(), DONE);
  });

  test(`${release} raw throw ends an active reader and interrupts its native turn once`, async (t) => {
    const peer = await lifecyclePeer(t, 'raw', release);
    const session = await peer.open();
    peer.state.hook = (message, native) => {
      if (methodOf(message) !== 'turn/start') return false;
      acknowledgeTurn(message, native, true);
      return true;
    };
    const { outputs } = startTurn(session);
    const reader = providerOutputIterator(outputs);
    await readEventsUntil(outputs, (event) => event.type === 'request.opened', 'the native approval');
    const failure = new Error('test reader departure');
    await assert.rejects(reader.throw!(failure), (error) => error === failure);
    assert.deepEqual(await reader.next(), DONE);
    await waitUntil(() => peer.writes('turn/interrupt').length > 0, 'the interrupt on reader departure');
    await session.close(CLOSE);
    assert.equal(peer.writes('turn/interrupt').length, 1);
  });
}

for (const change of ['unchanged', 'withdrawn', 'restored', 'withdrawn during display']) {
  test(`a verified terminal queued by close preserves admission only with valid approval (${change})`, async (t) => {
    let onDisplay: (() => void) | undefined;
    const run = await approvedSession(t, {
      options: { displayPolicy(value) {
        if (value === 'gpt-5.6-luna') onDisplay?.();
        return value;
      } },
      turn: ({ threadId }) => ({ beforeReceipt: [{ method: 'thread/settings/updated', params: {
        threadId, threadSettings: { model: 'gpt-5.6-luna', effort: 'low', modelProvider: 'openai' },
      } }] }),
    });
    const { outputs } = run.session.startTurn(task);
    await readEventsUntil(outputs, event => event.type === 'turn.started', 'the native start');
    if (change === 'restored') run.approvals.clear();
    await run.session.close(CLOSE);
    if (change === 'withdrawn') run.approvals.clear();
    if (change === 'restored') run.approvals.set(run.input.sessionId, run.approval);
    if (change === 'withdrawn during display') onDisplay = () => run.approvals.clear();
    const selection = report(await Array.fromAsync(readProviderOutputs(outputs)));
    if (change === 'withdrawn during display') assert.equal(run.approvals.size, 0);
    assert.equal(selection.kind, 'reported');
    assert.equal(selection.admission, change === 'unchanged' ? 'checked_before_send' : 'invalidated');
  });
}

for (const change of [
  'unchanged', 'withdrawn', 'expired', 'queued by close', 'withdrawn after tier mismatch',
  'masked', 'masked and withdrawn', 'masked and withdrawn on final pull',
]) {
  test(`a controlled receipt reflects admission at terminal delivery (${change})`, async t => {
    if (change === 'expired') t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    let onDisplay = () => false;
    const mismatch = change === 'withdrawn after tier mismatch';
    const run = await controls(t, {
      displayPolicy(value, { field }) {
        if (field === 'threadId' && onDisplay()) return '[redacted]';
        return value;
      },
      turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, mismatch ? { serviceTier: null } : {})] }),
    });
    const { input, launch } = await run.approve({ ...pair, serviceTier: { kind: 'listed', id: 'priority' } });
    const session = await run.adapter.createSession(input);
    const { outputs } = session.startTurn({ ...task, interactionMode: launch.interactionMode });
    await readEventsUntil(outputs, event => event.type === 'turn.started', 'the controlled start');
    if (change === 'queued by close') await session.close(CLOSE);
    let displays = 0;
    onDisplay = () => {
      if (!launch.receipt().ids.turnId) return false;
      if (++displays === 1 && change === 'masked and withdrawn on final pull') return false;
      if (change.includes('withdrawn')) run.approvals.clear();
      if (change === 'expired') t.mock.timers.setTime(launch.proposal.expiresAtMs + 1);
      return change.startsWith('masked');
    };
    const selection = report(await Array.fromAsync(readProviderOutputs(outputs)));
    assert.ok(displays > 0);
    if (change.includes('withdrawn')) assert.equal(run.approvals.size, 0);
    if (change.startsWith('masked')) assert.deepEqual(selection, { kind: 'unavailable', reason: 'protected' });
    else {
      assert.equal(selection.kind, 'reported');
      assert.equal(selection.admission, change === 'unchanged' ? 'checked_before_send' : 'invalidated');
    }
    const delivered = launch.receipt();
    assert.deepEqual(delivered.invalidation, change === 'unchanged' || change === 'masked' ? undefined
      : mismatch ? controlReason('mismatch', 'observe', 'serviceTier') : controlReason('stale', 'observe'));
    if (change !== 'queued by close') await session.close(CLOSE);
    await run.instance.dispose();
    const receipt = parseCodexControlReceipt(launch.receipt());
    assert.equal(receipt.send, 'settled');
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.cleanup, 'confirmed');
    assert.deepEqual(receipt.invalidation, delivered.invalidation);
  });
}
