// ------------------------------------------------------------------------------------------------
//                inboxCloseAttribution.test.mjs - Attached OpenCode retains each inbox withdrawal's owner
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { readOpenCodeRecording } from '../src/testing/index.ts';
import { createOpenCodeAttachHarness } from './support/attachHarness.ts';
import { openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.ts';
import { RECORDED, releaseScriptedInterrupt, SESSION_PATH } from './support/lifecycleScene.ts';
import { nativeFetch, routeOf } from './support/writeScene.ts';

const inboxId = 'msg_peer_steer';
const inboxPath = SESSION_PATH + '/inbox';
const withdrawal = 'DELETE ' + inboxPath + '/' + inboxId;
const limits = { serverStartTimeoutMs: 1500, requestTimeoutMs: 1000, closeTimeoutMs: 550, disposeTimeoutMs: 900 };
const cleanup = (work) => Promise.resolve(work).then(() => 'closed', ({ reasonCode, message, owed }) => ({ reasonCode: reasonCode ?? message, owed }));
const steerRoute = (route, init) => route === `POST ${SESSION_PATH}/prompt` && JSON.parse(init.body).delivery === 'steer';

async function attachedInbox(t, fetch, onDiagnostic, inboxCancelEvents,
  { timeout = limits, failures = 0, enqueueSteer = true, interrupt = false } = {}) {
  const enqueue = readOpenCodeRecording('image-and-skill').find(({ event }) => event?.type === 'session.inbox.enqueued').event;
  const events = openCodeSyntheticTurn([{ event: { type: 'session.text.started',
    data: { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_steer_target', ordinal: 0 } } }]).slice(0, -1);
  if (enqueueSteer) events.push({ gate: 'steer', event: { ...enqueue, data: { ...enqueue.data, sessionID: OPENCODE_TEST_SESSION, inboxID: inboxId } } });
  if (interrupt) {
    const end = readOpenCodeRecording('nested-subagents-interrupt').find(({ event }) => event?.type === 'session.execution.interrupted').event;
    events.push({ gate: 'interrupt', event: { ...end, data: { ...end.data, sessionID: OPENCODE_TEST_SESSION } } });
  }
  const peer = await createOpenCodeAttachHarness({ ...RECORDED, steered: true, inboxCancelEvents, events: [events],
    inboxCancelFailures: { [inboxId]: failures }, interruptEventsHeld: interrupt }, { options: { fetch, limits: timeout, onDiagnostic } });
  t.after(() => peer.dispose().catch(() => undefined));
  const session = await peer.resumeSession();
  const turn = session.startTurn(openCodeTurn('Observe'));
  const outputs = turn.outputs[Symbol.asyncIterator]();
  for (;;) {
    const next = await outputs.next();
    assert.equal(next.done, false);
    if (next.value.event?.type === 'item.started') break;
  }
  const inbox = new URL(inboxPath, peer.server().url);
  inbox.searchParams.set('location[directory]', peer.workspace);
  return { peer, session,
    turnId: turn.turnId,
    steer: (text, signal) => session.steering.steerTurn({ turnId: turn.turnId, signal, parts: [{ type: 'text', text }] }),
    pending: async () => (await (await nativeFetch(inbox)).json()).data.map(({ id }) => id) };
}

test('an abandoned steer reports its own withdrawal after close and disposal release their waits', { timeout: 12000 }, async (t) => {
  const receipt = Promise.withResolvers();
  const deleting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reported = Promise.withResolvers();
  const reports = [];
  let withdrawals = 0;
  let interrupt;
  const { peer, session, turnId, steer, pending } = await attachedInbox(t, async (url, init) => {
    const route = routeOf(url, init);
    const response = await nativeFetch(url, init);
    if (steerRoute(route, init)) receipt.resolve((await response.clone().json()).data.id);
    if (route === `POST ${SESSION_PATH}/interrupt`) interrupt = new URL(url);
    // The attached interrupt reads activity after consuming its HTTP acknowledgment.
    if (interrupt && route === 'GET /api/session/active') {
      const held = interrupt;
      interrupt = undefined;
      await releaseScriptedInterrupt(held);
    }
    if (route === withdrawal && ++withdrawals === 1) {
      deleting.resolve(response.status);
      await release.promise;
    }
    return response;
  }, ({ reasonCode, operation, outcome, status }) => {
    if (reasonCode === 'opencode_write_settled_unawaited' && operation === 'session.inbox.cancel') {
      reports.push([outcome, status]);
      reported.resolve();
    }
  }, undefined, { interrupt: true });
  const caller = new AbortController();
  try {
    const steering = steer('Continue', caller.signal);
    assert.equal(await receipt.promise, inboxId);
    assert.deepEqual(await session.interruption.interruptTurn({ turnId, reason: 'user_requested' }), { status: 'completed' });
    assert.equal(await deleting.promise, 204);
    caller.abort();
    assert.equal((await steering).status, 'delivery_uncertain');
    assert.deepEqual(await cleanup(session.close({ reason: 'shutdown' })), {
      reasonCode: 'opencode_close_deadline_exceeded', owed: ['session.inbox.cancel'],
    });
    assert.deepEqual(await cleanup(peer.instance.dispose()), {
      reasonCode: 'opencode_instance_dispose_deadline_exceeded', owed: ['session.inbox.cancel'],
    });
    assert.deepEqual(reports, []);
    release.resolve();
    await reported.promise;
    assert.equal(await cleanup(peer.instance.dispose()), 'closed');
    assert.deepEqual(await pending(), []);
    assert.deepEqual(reports, [['answered', 204]]);
  } finally {
    caller.abort();
    release.resolve();
    if (interrupt) await releaseScriptedInterrupt(interrupt);
  }
});

for (const mode of ['reset before DELETE', 'reset after DELETE', 'unidentified steer', 'held steer', 'ordinary cancellation']) {
  test(`attached inbox cleanup accounts for ${mode}`, { timeout: 10000 }, async (t) => {
    const firstReceipt = Promise.withResolvers();
    const secondEntered = Promise.withResolvers();
    const releaseSecond = Promise.withResolvers();
    let superseded = 0;
    const diagnostics = [];
    let withdrawals = 0;
    let steers = 0;
    const { peer, session, steer, pending } = await attachedInbox(t, async (url, init) => {
      const route = routeOf(url, init);
      if (route === withdrawal && ++withdrawals === 1 && mode === 'reset before DELETE') throw new TypeError('reset before DELETE');
      const steering = steerRoute(route, init);
      if (steering && ++steers === 2) {
        secondEntered.resolve();
        if (mode === 'held steer') await releaseSecond.promise;
        throw new TypeError('reset before the second steer reached OpenCode');
      }
      const response = await nativeFetch(url, init);
      if (steering) firstReceipt.resolve((await response.clone().json()).data.id);
      if (route === withdrawal && withdrawals === 1 && mode === 'reset after DELETE') {
        await response.arrayBuffer();
        throw new TypeError('reset after DELETE');
      }
      return response;
    }, ({ reasonCode, operation, outcome }) => {
      if (reasonCode === 'opencode_inbox_cancel_superseded') superseded++;
      if (operation === 'session.inbox.cancel') diagnostics.push(outcome);
    }, mode === 'ordinary cancellation' ? undefined : true);
    const caller = new AbortController();
    const first = steer('First', caller.signal);
    assert.equal(await firstReceipt.promise, inboxId);
    assert.deepEqual(await pending(), [inboxId]);
    const unidentified = mode === 'unidentified steer' || mode === 'held steer';
    if (unidentified) {
      const secondCaller = new AbortController();
      const second = steer('Second', secondCaller.signal);
      t.after(() => { secondCaller.abort(); releaseSecond.resolve(); });
      await secondEntered.promise;
      if (mode === 'held steer') secondCaller.abort();
      assert.equal((await second).status, 'delivery_uncertain');
    }
    caller.abort();
    assert.equal((await first).status, 'delivery_uncertain');

    const close = () => cleanup(session.close({ reason: 'shutdown' }));
    const firstClose = await close();
    if (mode === 'ordinary cancellation') {
      assert.deepEqual({ close: firstClose, pending: await pending(), withdrawals }, { close: 'closed', pending: [], withdrawals: 1 });
      return;
    }
    const secondClose = await close();
    const disposal = await cleanup(peer.instance.dispose());
    assert.deepEqual(await pending(), []);
    const operation = unidentified ? 'session.prompt' : 'session.inbox.cancel';
    assert.deepEqual(firstClose.owed, [operation]);
    assert.deepEqual(secondClose, { reasonCode: 'opencode_close_deadline_exceeded', owed: [operation] });
    assert.deepEqual(disposal, { reasonCode: 'opencode_instance_dispose_deadline_exceeded', owed: [operation] });
    assert.equal(withdrawals, mode === 'reset before DELETE' ? 2 : 1);
    assert.deepEqual(diagnostics, []);
    assert.equal(superseded, mode === 'reset before DELETE' ? 1 : 0);
  });
}

for (const mode of ['reset', 'refused', 'retry disposal', 'identified during retry']) {
  test(`an unidentified steer leaves other withdrawals retryable (${mode})`, { timeout: 15000 }, async (t) => {
    const receipt = Promise.withResolvers();
    const secondEntered = Promise.withResolvers();
    const identifying = Promise.withResolvers();
    const releaseIdentity = Promise.withResolvers();
    const identityHeld = mode === 'identified during retry';
    let [steers, deletes] = [0, 0];
    const { peer, session, steer, pending } = await attachedInbox(t, async (url, init) => {
      const route = routeOf(url, init);
      if (route === withdrawal) {
        deletes++;
        if (mode === 'reset' && deletes === 1) throw new TypeError('reset before DELETE reached OpenCode');
        if ((mode === 'refused' && deletes === 1) || (mode === 'retry disposal' && deletes < 3)) {
          return Response.json({}, { status: 503 });
        }
      }
      const steering = steerRoute(route, init);
      if (steering && ++steers === 2) {
        secondEntered.resolve();
        throw new TypeError('reset before the second steer reached OpenCode');
      }
      const response = await nativeFetch(url, init);
      if (steering) {
        receipt.resolve((await response.clone().json()).data.id);
        if (identityHeld) {
          await secondEntered.promise;
          await response.arrayBuffer();
          throw new TypeError('the first receipt reset after OpenCode accepted the steer');
        }
      }
      if (identityHeld && route === `GET ${inboxPath}`) {
        identifying.resolve();
        await releaseIdentity.promise;
      }
      return response;
    });
    const caller = new AbortController();
    try {
      const first = steer('First', caller.signal);
      assert.equal(await receipt.promise, inboxId);
      assert.deepEqual(await pending(), [inboxId]);
      if (identityHeld) await identifying.promise;
      assert.equal((await steer('Second')).status, 'delivery_uncertain');
      caller.abort();
      assert.equal((await first).status, 'delivery_uncertain');

      const close = () => cleanup(session.close({ reason: 'shutdown' }));
      const dispose = () => cleanup(peer.instance.dispose());
      const firstOwed = identityHeld ? ['session.prompt'] : mode === 'reset' ? ['session.inbox.cancel', 'session.prompt'] : ['session.prompt'];
      assert.deepEqual(await close(), { reasonCode: 'opencode_close_deadline_exceeded', owed: firstOwed });
      assert.deepEqual(await pending(), [inboxId]);
      assert.equal(deletes, identityHeld ? 0 : 1);

      if (mode === 'retry disposal') {
        assert.deepEqual(await dispose(), { reasonCode: 'opencode_instance_dispose_deadline_exceeded', owed: ['session.prompt'] });
        assert.deepEqual(await pending(), [inboxId]);
        assert.equal(deletes, 2);
        assert.deepEqual(await dispose(), { reasonCode: 'opencode_instance_dispose_deadline_exceeded', owed: ['session.prompt'] });
      } else {
        const retry = close();
        await new Promise((resolve) => setImmediate(resolve));
        releaseIdentity.resolve();
        assert.deepEqual(await retry, { reasonCode: 'opencode_close_deadline_exceeded',
          owed: mode === 'reset' ? ['session.inbox.cancel', 'session.prompt'] : ['session.prompt'] });
      }
      assert.deepEqual(await pending(), []);
      assert.equal(deletes, identityHeld ? 1 : mode === 'retry disposal' ? 3 : 2);
    } finally {
      secondEntered.resolve();
      releaseIdentity.resolve();
      caller.abort();
    }
  });
}

test('a late steer receipt still belongs to the close whose deadline outlasts disposal', { timeout: 12000 }, async (t) => {
  const accepted = Promise.withResolvers();
  const receipt = Promise.withResolvers();
  const withdrawals = [];
  const { peer, session, steer, pending } = await attachedInbox(t, async (url, init) => {
    const route = routeOf(url, init);
    const response = await nativeFetch(url, init);
    if (steerRoute(route, init)) {
      accepted.resolve((await response.clone().json()).data.id);
      await receipt.promise;
    }
    if (route === withdrawal) withdrawals.push(response.status);
    return response;
  }, undefined, undefined, { timeout: { ...limits, closeTimeoutMs: 2400, disposeTimeoutMs: 400 }, enqueueSteer: false });
  const caller = new AbortController();
  try {
    const steering = steer('Continue', caller.signal);
    assert.equal(await accepted.promise, inboxId);
    assert.deepEqual(await pending(), [inboxId]);
    caller.abort();
    assert.equal((await steering).status, 'delivery_uncertain');
    const close = cleanup(session.close({ reason: 'shutdown' }));
    assert.deepEqual(await cleanup(peer.instance.dispose()), {
      reasonCode: 'opencode_instance_dispose_deadline_exceeded', owed: ['session.prompt'],
    });
    receipt.resolve();
    assert.deepEqual({ close: await close, pending: await pending(), withdrawals }, { close: 'closed', pending: [], withdrawals: [204] });
  } finally {
    caller.abort();
    receipt.resolve();
  }
});

test('overlapping public close and disposal each send a DELETE while the entry is owed', { timeout: 10000 }, async (t) => {
  const receipt = Promise.withResolvers();
  const releaseReceipt = Promise.withResolvers();
  const closeDelete = Promise.withResolvers();
  const releaseDelete = Promise.withResolvers();
  const disposalDelete = Promise.withResolvers();
  let withdrawals = 0;
  const { peer, session, steer, pending } = await attachedInbox(t, async (url, init) => {
    const route = routeOf(url, init);
    if (steerRoute(route, init)) {
      const response = await nativeFetch(url, init);
      receipt.resolve();
      await releaseReceipt.promise;
      return response;
    }
    if (route === withdrawal && ++withdrawals === 1) {
      closeDelete.resolve();
      await releaseDelete.promise;
    }
    const response = await nativeFetch(url, init);
    if (route === withdrawal && withdrawals === 2) disposalDelete.resolve(response.status);
    return response;
  }, undefined, undefined, { timeout: { ...limits, closeTimeoutMs: 2400, disposeTimeoutMs: 1600 }, enqueueSteer: false });
  const caller = new AbortController();
  try {
    const steering = steer('Continue', caller.signal);
    await receipt.promise;
    caller.abort();
    assert.equal((await steering).status, 'delivery_uncertain');
    const closing = cleanup(session.close({ reason: 'shutdown' }));
    releaseReceipt.resolve();
    await closeDelete.promise;
    const disposing = cleanup(peer.instance.dispose());
    assert.equal(await Promise.race([disposalDelete.promise, disposing]), 204);
    assert.deepEqual(await pending(), []);
    releaseDelete.resolve();
    assert.deepEqual(await Promise.all([closing, disposing]), ['closed', 'closed']);
    assert.equal(withdrawals, 2);
  } finally {
    caller.abort();
    releaseReceipt.resolve();
    releaseDelete.resolve();
  }
});

test('each cleanup retries the same entry while the steer’s withdrawal response is held', { timeout: 45000 }, async (t) => {
  const firstWithdrawal = Promise.withResolvers();
  const release = Promise.withResolvers();
  const withdrawals = [];
  const superseded = [];
  const { peer, session, steer, pending } = await attachedInbox(t, async (url, init) => {
    const response = await nativeFetch(url, init);
    if (routeOf(url, init) === withdrawal) {
      withdrawals.push(response.status);
      if (withdrawals.length === 1) firstWithdrawal.resolve(response.status);
      if (response.status === 503) await release.promise;
    }
    return response;
  }, ({ reasonCode }) => {
    if (reasonCode === 'opencode_inbox_cancel_superseded') superseded.push(reasonCode);
  }, undefined, { failures: 3 });
  const caller = new AbortController();
  try {
    const steering = steer('Continue', caller.signal);
    assert.equal(await firstWithdrawal.promise, 503);
    caller.abort();
    assert.equal((await steering).status, 'delivery_uncertain');
    const close = () => cleanup(session.close({ reason: 'shutdown' }));
    const stillOwed = { reasonCode: 'opencode_close_deadline_exceeded', owed: ['session.inbox.cancel'] };
    assert.deepEqual(await close(), stillOwed);
    assert.deepEqual(await close(), stillOwed);
    assert.deepEqual(await pending(), [inboxId]);
    assert.deepEqual(await cleanup(peer.instance.dispose()), {
      reasonCode: 'opencode_instance_dispose_deadline_exceeded', owed: ['session.inbox.cancel'],
    });
    assert.deepEqual({ pending: await pending(), withdrawals, superseded: superseded.length }, {
      pending: [], withdrawals: [503, 503, 503, 204], superseded: 3,
    });
    release.resolve();
    assert.equal(await cleanup(peer.instance.dispose()), 'closed');
  } finally {
    caller.abort();
    release.resolve();
  }
});
