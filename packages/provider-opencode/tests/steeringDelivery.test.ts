// ------------------------------------------------------------------------------------------------
//                steeringDelivery.test.ts - A steer is delivered only once OpenCode delivers it into the running turn (D49)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderSession, AgentTurnSteeringResult } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeTurn, OPENCODE_TEST_SESSION, until, type OpenCodeHarness } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const STEER = 'msg_peer_steer';
/** A session OpenCode does not know: the router asks about it when it reads it, so its lookup proves what came before was read. */
const READ_MARKER = 'ses_steer_read_marker';

const inbox = (type: string, inboxID: string, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID, inboxID, ...(type === 'session.inbox.enqueued' ? { item: { type: 'user' } } : {}) } } });
/** A turn OpenCode is running: its prompt delivered and its answer started. */
const running: readonly OpenCodeRecordedEvent[] = [inbox('session.inbox.enqueued', 'msg_steer_prompt', 'prompt'),
  { event: { type: 'session.execution.started', data: { sessionID } } }, inbox('session.inbox.delivered', 'msg_steer_prompt'),
  { event: { type: 'session.text.started', data: { sessionID, assistantMessageID: 'msg_steer_text', ordinal: 0 } } }];

const steers = (harness: OpenCodeHarness) => harness.requests().filter((entry) => entry.kind === 'request' && entry.body?.delivery === 'steer').length;
const cancels = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'DELETE' && entry.path.endsWith(`/inbox/${STEER}`)).map((entry) => entry.path);

/** Starts the turn and stops reading once OpenCode started answering, as an application busy elsewhere does. */
async function answering(session: AgentProviderSession) {
  const execution = session.startTurn(openCodeTurn('Work'));
  const outputs = execution.outputs[Symbol.asyncIterator]();
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event' && next.value.event.type === 'item.started') return { execution, outputs };
  }
  return assert.fail('the turn ended before OpenCode started answering');
}

function steer(session: AgentProviderSession, turnId: string): Promise<AgentTurnSteeringResult> {
  if (session.steering.kind !== 'supported') return assert.fail('steering is offered');
  return Promise.resolve(session.steering.steerTurn({ turnId: turnId as never, parts: [{ type: 'text', text: 'Also this' }] }));
}

async function drain(outputs: AsyncIterator<unknown>): Promise<void> {
  for (let next = await outputs.next(); !next.done; next = await outputs.next());
}

test('a steer OpenCode holds in its inbox while the turn waits for approval is not delivered: the interrupt ends the turn first, '
  + 'and the provider cancels the entry', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ steered: true, inboxCancelEvents: true, events: [[...running,
    { event: { type: 'permission.asked', data: { id: 'per_steer_waiting', sessionID, action: 'shell', resources: ['ls'], save: [] } } },
    inbox('session.inbox.enqueued', STEER, 'steer'),
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } },
  ]] });
  try {
    const session = await harness.createSession();
    const { execution, outputs } = await answering(session);
    const steered = steer(session, execution.turnId);
    await until(() => steers(harness) === 1, 'OpenCode to admit the steer');
    if (session.interruption.kind !== 'supported') assert.fail('interruption is offered');
    await session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' });
    const result = await steered;
    assert.equal(result.status, 'rejected', `nothing reached the turn, got ${result.status}`);
    assert.deepEqual(cancels(harness), [`/api/session/${sessionID}/inbox/${STEER}`]);
    await drain(outputs);
  } finally {
    await harness.dispose();
  }
});

test('a steer after OpenCode ended the turn\'s execution, which the application has not read yet, is refused without being sent',
  { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ steered: true, events: [[...running,
      { event: { type: 'session.execution.succeeded', data: { sessionID } } },
      { event: { type: 'session.step.started', data: { sessionID: READ_MARKER, index: 0 } } },
    ]] });
    try {
      const session = await harness.createSession();
      const { execution, outputs } = await answering(session);
      await until(() => harness.requests().some((entry) => entry.path === `/api/session/${READ_MARKER}`), 'the execution\'s end to be read');
      const result = await steer(session, execution.turnId);
      assert.equal(result.status, 'rejected', `the turn's execution had ended, got ${result.status}`);
      assert.equal(steers(harness), 0, 'OpenCode would have started an execution of its own for it');
      await drain(outputs);
    } finally {
      await harness.dispose();
    }
  });

test('a steer OpenCode delivers only into a later execution of its own is not delivered to the turn', { timeout: 30_000 }, async () => {
  const routed = Promise.withResolvers<void>();
  let steering = false;
  const harness = await createOpenCodeHarness({ steered: true, events: [[...running, inbox('session.inbox.enqueued', STEER, 'steer'),
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
    { event: { type: 'session.execution.started', data: { sessionID } } }, inbox('session.inbox.delivered', STEER),
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
    { event: { type: 'session.step.started', data: { sessionID: READ_MARKER, index: 0 } } },
  ]] }, { options: { async fetch(url, init) {
    const response = await fetch(url, init);
    const path = new URL(String(url)).pathname;
    if (path === `/api/session/${READ_MARKER}`) routed.resolve();
    // Either the receipt or the pending inbox lookup can identify the steer. Hold both until the
    // router has seen the later delivery, or the first execution's end can trigger a valid withdrawal.
    if (steering && (path === `/api/session/${sessionID}/prompt` || path === `/api/session/${sessionID}/inbox`)) await routed.promise;
    return response;
  } } });
  try {
    const session = await harness.createSession();
    const { execution, outputs } = await answering(session);
    steering = true;
    const result = await steer(session, execution.turnId);
    assert.equal(result.status, 'delivery_uncertain', `OpenCode ran it in an execution no turn owns, got ${result.status}`);
    assert.equal(result.error.code, 'opencode_steer_consumed_elsewhere');
    assert.equal(steers(harness), 1);
    await drain(outputs);
    assert.deepEqual(cancels(harness), []);
  } finally {
    routed.resolve();
    await harness.dispose();
  }
});

test('a steer OpenCode delivers into the running turn is delivered, and is left alone at the turn\'s end', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ steered: true, events: [[...running, inbox('session.inbox.enqueued', STEER, 'steer'),
    inbox('session.inbox.delivered', STEER), { event: { type: 'session.execution.succeeded', data: { sessionID } } }]] });
  try {
    const session = await harness.createSession();
    const { execution, outputs } = await answering(session);
    assert.deepEqual(await steer(session, execution.turnId), { status: 'delivered' });
    await drain(outputs);
    assert.deepEqual(cancels(harness), []);
  } finally {
    await harness.dispose();
  }
});
