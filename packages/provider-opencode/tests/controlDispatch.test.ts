// ------------------------------------------------------------------------------------------------
//                controlDispatch.test.ts - Overlapping OpenCode controls share their native dispatch (D46, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness, type OpenCodeAttachHarness } from './support/attachHarness.js';
import { ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, until } from './support/harness.js';
import { createTransport } from './support/transport.js';

const root = OPENCODE_TEST_SESSION;
const child = 'ses_joined_steer_child';
const firstSteer = 'msg_peer_steer';
const secondSteer = 'msg_second_steer';
const interruptPath = `/api/session/${root}/interrupt`;

const answering = openCodeSyntheticTurn([
  { event: { type: 'session.text.started', data: { sessionID: root, assistantMessageID: 'msg_control_dispatch', ordinal: 0 } } },
]).slice(0, -1);

const writes = (harness: OpenCodeAttachHarness, method: string, path: string) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === method && entry.path === path);

async function start(session: AgentProviderSession) {
  const execution = session.startTurn(openCodeTurn('Keep working'));
  const outputs = execution.outputs[Symbol.asyncIterator]();
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event' && next.value.event.type === 'item.started') return execution;
  }
  return assert.fail('the root did not start answering');
}

test('overlapping turn interrupts settle over HTTP without a terminal stream event', { timeout: 25_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ interruptSettleMs: 300, events: [answering] });
  try {
    const session = await harness.createSession();
    const { turnId } = await start(session);
    const interruption = session.interruption;
    assert.ok(interruption.kind === 'supported');
    const request = { turnId, reason: 'user_requested' } as const;
    assert.deepEqual(await Promise.all([interruption.interruptTurn(request), interruption.interruptTurn(request)]),
      [{ status: 'completed' }, { status: 'completed' }]);
    assert.equal(writes(harness, 'POST', interruptPath).length, 1);
    assert.deepEqual(harness.requests().filter((entry) => entry.kind === 'interrupt-settled').map((entry) => entry.sessionID), [root]);
  } finally {
    await harness.dispose();
  }
});

test('an ended prior turn does not confirm the interruption of a new queued turn', { timeout: 25_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ interruptFailures: 1, events: [
    openCodeSyntheticTurn([]),
    [{ gate: 'prompt', event: { type: 'session.inbox.enqueued',
      data: { sessionID: root, inboxID: 'msg_queued_interrupt', item: { type: 'user' } } } }],
  ] });
  try {
    const session = await harness.createSession();
    const previous = await runOpenCodeTurn(session, openCodeTurn('Finish the first turn'));
    assert.deepEqual(ofType(previous, 'turn.completed').map(({ payload }) => payload.outcome), ['completed']);
    const execution = session.startTurn(openCodeTurn('Queue the second turn', '2'));
    const next = await execution.outputs[Symbol.asyncIterator]().next();
    assert.equal(next.value?.kind === 'event' && next.value.event.type, 'turn.started');
    assert.ok(session.interruption.kind === 'supported');
    assert.deepEqual(await session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' }), { status: 'accepted' });
    assert.equal(writes(harness, 'POST', interruptPath).length, 1);
  } finally {
    await harness.dispose();
  }
});

for (const sessionID of [root, child]) {
  test(`overlapping identical steers share delivery for ${sessionID}, and a later steer dispatches again`, { timeout: 25_000 }, async () => {
    const collaboration: readonly OpenCodeRecordedEvent[] = sessionID === child ? [
      { event: { type: 'session.created', data: { sessionID, parentID: root, title: 'Keep counting' } } },
      { event: { type: 'session.execution.started', data: { sessionID } } },
    ] : [];
    const delivery = (inboxID: string): readonly OpenCodeRecordedEvent[] => [
      { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID, inboxID, item: { type: 'user' } } } },
      { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID } } },
    ];
    const path = `/api/session/${sessionID}/prompt`;
    const holdFirst = Promise.withResolvers<void>();
    let count = 0;
    const transport = createTransport({}, async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const response = await fetch(input, init);
      if (url.pathname !== path || typeof init?.body !== 'string' || JSON.parse(init.body).delivery !== 'steer') return response;
      if (++count === 1) {
        await holdFirst.promise;
        return response;
      }
      const receipt = await response.json();
      return Response.json({ ...receipt, data: { ...receipt.data, id: secondSteer } });
    });
    const harness = await createOpenCodeAttachHarness({ steered: true,
      events: [[...answering, ...collaboration, ...delivery(firstSteer), ...delivery(secondSteer)]] },
    { options: { fetch: transport.fetch } });
    try {
      const session = await harness.createSession();
      const execution = session.startTurn(openCodeTurn('Keep working'));
      let steer: () => Promise<unknown>;
      const parts = [{ type: 'text', text: 'Check the answer again' }] as const;
      const outputs = execution.outputs[Symbol.asyncIterator]();
      for (;;) {
        const next = await outputs.next();
        if (next.done) assert.fail('OpenCode ended before the steer target ran');
        if (next.value.kind !== 'event') continue;
        if (sessionID === root && next.value.event.type === 'item.started') {
          const port = session.steering;
          assert.ok(port.kind === 'supported');
          steer = async () => (await port.steerTurn({ turnId: execution.turnId, parts })).status;
          break;
        }
        if (sessionID === child && next.value.event.type === 'collaboration.updated') {
          const { collaborationId } = next.value.event.payload.node;
          const port = session.collaboration;
          assert.ok(port.kind === 'supported');
          steer = async () => (await port.controlCollaboration({ control: { action: 'steer', collaborationId, parts } })).status;
          break;
        }
      }
      const first = steer();
      const repeated = steer();
      await until(() => count > 0, 'the first steer response');
      holdFirst.resolve();
      const expected = sessionID === root ? 'delivered' : 'running';
      assert.deepEqual(await Promise.all([first, repeated]), [expected, expected]);
      const sent = () => writes(harness, 'POST', path).filter((entry) => entry.body?.delivery === 'steer').map((entry) => entry.body.text);
      assert.deepEqual(sent(), ['Check the answer again']);
      assert.equal(await steer(), expected);
      assert.deepEqual(sent(), ['Check the answer again', 'Check the answer again']);
    } finally {
      holdFirst.resolve();
      await harness.dispose();
    }
  });
}

test('close withdraws an entry even while steering has its own DELETE in flight', { timeout: 25_000 }, async () => {
  const inboxPath = `/api/session/${root}/inbox/${firstSteer}`;
  const holdCancel = Promise.withResolvers<void>();
  let firstCancel = false;
  const delayCancel: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === inboxPath && init?.method === 'DELETE' && !firstCancel) {
      firstCancel = true;
      await holdCancel.promise;
    }
    return fetch(input, init);
  };
  // `completed` needs OpenCode's acknowledgment consumed before the execution's end (an attached event alone could be a
  // peer's), so the end follows the activity read the interrupt makes once it consumed the acknowledgment.
  const harness = await createOpenCodeAttachHarness({ steered: true, interruptEventsAfterActiveRead: true, events: [[...answering,
    { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID: root, inboxID: firstSteer, item: { type: 'user' } } } },
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: root } } },
  ]] }, { options: { fetch: delayCancel } });
  try {
    const session = await harness.createSession();
    const { turnId } = await start(session);
    assert.ok(session.steering.kind === 'supported' && session.interruption.kind === 'supported');
    const steering = session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Hold this input' }] });
    await until(() => writes(harness, 'POST', `/api/session/${root}/prompt`).length === 2, 'OpenCode to receive the steer');
    assert.deepEqual(await session.interruption.interruptTurn({ turnId, reason: 'user_requested' }), { status: 'completed' });
    await until(() => firstCancel, 'the withdrawal to start');
    const closing = session.close({ reason: 'shutdown' });
    await until(() => writes(harness, 'DELETE', inboxPath).length === 1, 'the close to withdraw the entry');
    holdCancel.resolve();
    await closing;
    const result = await steering;
    assert.equal(result.status, 'rejected');
    assert.equal(result.status === 'rejected' && result.error.code, 'opencode_steer_not_consumed');
    assert.equal(writes(harness, 'DELETE', inboxPath).length, 2);
  } finally {
    holdCancel.resolve();
    await harness.dispose();
  }
});

test('close waits for an in-flight steer admission before canceling that inbox entry', { timeout: 25_000 }, async () => {
  const promptPath = `/api/session/${root}/prompt`;
  const inboxPath = `/api/session/${root}/inbox/${firstSteer}`;
  const received = Promise.withResolvers<string>();
  const releaseReceipt = Promise.withResolvers<void>();
  const delayReceipt: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const response = await fetch(input, init);
    if (url.pathname === promptPath && typeof init?.body === 'string' && JSON.parse(init.body).delivery === 'steer') {
      const receipt = await response.clone().json() as { data: { id: string } };
      received.resolve(receipt.data.id);
      await releaseReceipt.promise;
    }
    return response;
  };
  const harness = await createOpenCodeAttachHarness({ steered: true, events: [answering] }, { options: { fetch: delayReceipt } });
  try {
    const session = await harness.createSession();
    const { turnId } = await start(session);
    assert.ok(session.steering.kind === 'supported');
    const steering = session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Keep this in the inbox' }] });
    assert.equal(await received.promise, firstSteer);
    const inbox = new URL(`/api/session/${root}/inbox`, harness.server().url);
    inbox.searchParams.set('location[directory]', harness.workspace);
    const pending = async () => (await (await fetch(inbox)).json() as { data: { id: string }[] }).data.map(({ id }) => id);
    assert.deepEqual(await pending(), [firstSteer], 'the native receipt already acknowledges a queued entry');

    const close = Promise.resolve(session.close({ reason: 'shutdown' }));
    assert.equal(await Promise.race([close.then(() => 'closed'), delay(200, 'waiting')]), 'waiting');
    assert.deepEqual(await pending(), [firstSteer]);
    releaseReceipt.resolve();
    await close;
    assert.deepEqual(await pending(), []);
    assert.deepEqual(writes(harness, 'DELETE', inboxPath).map((write) => write.path), [inboxPath]);
    const result = await steering;
    assert.equal(result.status === 'rejected' && result.error.code, 'opencode_steer_not_consumed');
  } finally {
    releaseReceipt.resolve();
    await harness.dispose();
  }
});

test('compaction cancellation and close each withdraw the same pending compaction', { timeout: 25_000 }, async (context) => {
  const inboxID = 'msg_controlled_compaction';
  let inboxPath: string | undefined;
  const releaseCancel = Promise.withResolvers<void>();
  let cancellations = 0;
  context.signal.addEventListener('abort', () => releaseCancel.resolve(), { once: true });
  const fetchWithHeldCancel: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/compact') && typeof init?.body === 'string') inboxPath = `/api/session/${root}/inbox/${JSON.parse(init.body).id}`;
    if (url.pathname === inboxPath && init?.method === 'DELETE' && ++cancellations === 1) await releaseCancel.promise;
    return fetch(input, init);
  };
  const harness = await createOpenCodeAttachHarness({ events: [[
    { gate: 'compact', event: { type: 'session.inbox.enqueued', data: { sessionID: root, inboxID, item: { type: 'compaction' } } } },
  ]] }, { options: { fetch: fetchWithHeldCancel } });
  try {
    const session = await harness.createSession();
    assert.ok(session.operations.kind === 'supported');
    const signal = new AbortController();
    const operation = session.operations.invokeOperation({
      observationTurnId: parseAgentTurnId('compact-observation'),
      invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId('compact-session'),
        expectedRevision: 1, values: [] },
      signal: signal.signal,
    });
    const canceled = assert.rejects(Promise.resolve(operation), {
      name: 'AgentProviderDelegatedOperationError', operation: 'invoke_operation',
    });
    await until(() => writes(harness, 'POST', `/api/session/${root}/compact`).length === 1, 'compaction to be sent to OpenCode');
    signal.abort();
    await until(() => cancellations === 1, 'compaction cleanup to enter the inbox cancel');
    assert.ok(inboxPath);
    const target = inboxPath;
    const close = session.close({ reason: 'shutdown' });
    await until(() => writes(harness, 'DELETE', target).length === 1, 'the close to withdraw the compaction');
    releaseCancel.resolve();
    await Promise.all([canceled, close]);
    assert.deepEqual(writes(harness, 'DELETE', target).map((write) => write.path), [target, target]);
    assert.equal(writes(harness, 'GET', `/api/session/${root}/permission`).length, 1);
  } finally {
    releaseCancel.resolve();
    await harness.dispose();
  }
});

test('close retains a compaction admitted while its receipt is in flight', { timeout: 25_000 }, async (context) => {
  const inboxID = 'msg_compact_during_close';
  const compactPath = `/api/session/${root}/compact`;
  let inboxPath: string | undefined;
  const releaseReceipt = Promise.withResolvers<void>();
  let receiptReady = false;
  context.signal.addEventListener('abort', () => releaseReceipt.resolve(), { once: true });
  const holdReceipt: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (new URL(input instanceof Request ? input.url : String(input)).pathname === compactPath) {
      inboxPath = `/api/session/${root}/inbox/${JSON.parse(String(init?.body)).id}`;
      receiptReady = true;
      await releaseReceipt.promise;
    }
    return response;
  };
  const harness = await createOpenCodeAttachHarness({ events: [[
    { gate: 'compact', event: { type: 'session.inbox.enqueued', data: { sessionID: root, inboxID, item: { type: 'compaction' } } } },
  ]] }, { options: { fetch: holdReceipt } });
  try {
    const session = await harness.createSession();
    assert.ok(session.operations.kind === 'supported');
    // Close owns the stop; output refused after the stop ends as the session's AbortError.
    const outcome = assert.rejects(Promise.resolve(session.operations.invokeOperation({
      observationTurnId: parseAgentTurnId('compact-during-close'),
      invocation: { invocationId: parseAgentOperationInvocationId('compact-during-close'),
        operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
    })), { name: 'AbortError', message: 'The provider session was closed.' });
    await until(() => receiptReady, 'the compaction receipt');
    const close = Promise.resolve(session.close({ reason: 'shutdown' }));
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    releaseReceipt.resolve();
    await Promise.all([outcome, close]);
    assert.ok(inboxPath);
    assert.deepEqual(writes(harness, 'DELETE', inboxPath).map((entry) => entry.path), [inboxPath]);
  } finally {
    releaseReceipt.resolve();
    await harness.dispose();
  }
});
