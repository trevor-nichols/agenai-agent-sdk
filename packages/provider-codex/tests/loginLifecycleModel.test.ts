import assert from 'node:assert/strict';
import test from 'node:test';

import { isCodexAppServerRequest } from '../src/node/protocol.js';
import { CODEX_NEWEST_RECORDED_RELEASE } from './support/codexReleases.js';
import { ENTRY_POINTS, lifecyclePeer, PUBLIC_WAIT_MS } from './support/publicLifecycleHarness.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';

type Scenario = Readonly<{
  trigger: 'before first read' | 'cancel' | 'expiry';
  reader: 'held' | 'returned';
  cancelCaller: 'held' | 'aborted';
}>;

/**
 * Item 7 treats a reader that can still pull as a live owner, even between pulls. A returned reader is owed the login's
 * end once: a cancel caller that waited receives the cancel's own result, which never stands in for it. The cancel is a
 * separate public write: a cancel caller that left is owed Codex's answer once, whatever the reader does. The expiry
 * and the reader's return start a cancel of the provider's own, with no caller to report to.
 */
function expected(scenario: Scenario) {
  const sent = scenario.trigger !== 'before first read';
  const terminal = scenario.trigger === 'expiry' ? 'expired' : 'canceled';
  const cancelLeft = scenario.trigger === 'cancel' && scenario.cancelCaller === 'aborted';
  return {
    startWrites: sent ? 1 : 0,
    cancelWrites: sent ? 1 : 0,
    command: scenario.trigger === 'expiry' ? undefined
      : sent && scenario.cancelCaller === 'aborted' ? { status: 'accepted' } : { status: 'canceled' },
    progress: scenario.reader === 'held' ? [terminal] : [],
    reports: !sent ? [] : [
      ...(cancelLeft ? ['codex_call_answered_after_wait'] : []),
      ...(scenario.reader === 'returned' ? [`codex_login_${terminal}_after_wait`] : []),
    ],
  };
}

for (const api of ENTRY_POINTS) {
  for (const trigger of ['before first read', 'cancel', 'expiry'] as const) {
    for (const owner of ['held', 'returned'] as const) {
      for (const caller of ['held', 'aborted'] as const) {
        if (trigger === 'expiry' && caller === 'held') continue;
        const scenario = { trigger, reader: owner, cancelCaller: caller } satisfies Scenario;
        test(`${api} login outcome model: ${trigger}, reader ${owner}, cancel caller ${caller}`, async (t) => {
          const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, { signedOut: true });
          if (trigger === 'expiry') t.mock.timers.enable({ apis: ['setTimeout'] });
          const auth = peer.instance.adapter.authentication;
          assert.equal(auth.kind, 'supported');
          const canceled = Promise.withResolvers<() => void>();
          peer.state.hook = (message, native) => {
            if (!isCodexAppServerRequest(message)) return false;
            if (message.method === 'account/login/start') {
              native.push({ id: message.id, result: { type: 'chatgpt', authUrl: 'https://example.invalid', loginId: 'test-login' } });
              return true;
            }
            if (message.method !== 'account/login/cancel') return false;
            canceled.resolve(() => {
              native.push({ id: message.id, result: { status: 'canceled' } });
              native.push({ method: 'account/login/completed', params: { loginId: 'test-login', success: false, error: null } });
            });
            return true;
          };
          const attemptId = 'outcome-model-login';
          const reader = auth.start({
            attemptId, flow: 'browser',
            ...(trigger === 'expiry' ? { deadlineAt: new Date(Date.now() + 1000).toISOString() } : {}),
          })[Symbol.asyncIterator]();
          if (trigger !== 'before first read') {
            for (let step = await reader.next(); ; step = await reader.next()) {
              assert.equal(step.done, false);
              if (step.value.kind === 'authentication') {
                assert.equal(step.value.progress.status, 'awaiting_user');
                break;
              }
            }
          }
          if (trigger === 'expiry') t.mock.timers.tick(1000);
          const stop = new AbortController();
          const command = trigger !== 'expiry' ? Promise.resolve(auth.cancel({ attemptId, signal: stop.signal })) : undefined;
          const answer = trigger === 'before first read' ? undefined : await settleWithin(canceled.promise, 'cancel dispatch');
          if (caller === 'aborted') stop.abort();
          if (owner === 'returned') assert.deepEqual(await settleWithin(reader.return!(), 'return on the login reader', PUBLIC_WAIT_MS), { done: true, value: undefined });
          answer?.();
          const outputs = await Array.fromAsync({ [Symbol.asyncIterator]: () => reader });
          const receipt = await command;
          const want = expected(scenario);
          if (want.reports.length) await waitUntil(() => peer.reports('account/login/cancel').length > 0, 'one late cancellation answer');
          await peer.dispose();
          const progress = outputs.flatMap((output) => output.kind === 'authentication' ? [output.progress.status] : []);
          assert.deepEqual({
            startWrites: peer.writes('account/login/start').length,
            cancelWrites: peer.writes('account/login/cancel').length,
            command: receipt,
            progress,
            reports: peer.reports('account/login/cancel'),
          }, want);
        });
      }
    }
  }
}

for (const api of ENTRY_POINTS) {
  test(`${api} canceling unread logins keeps room for a later retained reader`, async (t) => {
    const peer = await lifecyclePeer(t, api, CODEX_NEWEST_RECORDED_RELEASE, { signedOut: true });
    const auth = peer.instance.adapter.authentication;
    assert.equal(auth.kind, 'supported');
    const first = auth.start({ attemptId: 'unread-login-first', flow: 'browser' });
    assert.deepEqual(await auth.cancel({ attemptId: 'unread-login-first' }), { status: 'canceled' });
    for (let index = 1; index <= 256; index++) {
      const attemptId = `unread-login-${index}`;
      auth.start({ attemptId, flow: 'browser' });
      assert.deepEqual(await auth.cancel({ attemptId }), { status: 'canceled' });
    }
    const outputs = await Array.fromAsync(first);
    assert.deepEqual(outputs.map((output) => output.kind === 'authentication' && output.progress.status), ['canceled']);
    assert.deepEqual(peer.writes('account/login/start'), []);
  });
}
