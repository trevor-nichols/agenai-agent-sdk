// ------------------------------------------------------------------------------------------------
//                controlBackpressure.test.ts - Native interruption evidence after paused turn output
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId,
  type AgentCollaborationId, type AgentEvent,
} from '@agen-ai/agent-protocol';

import { ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, until } from './support/harness.js';
import { createIngressHarness } from './support/ingressHarness.js';
import { createTransport } from './support/transport.js';

const root = OPENCODE_TEST_SESSION;
const child = 'ses_paused_control_child';
const part = { sessionID: root, assistantMessageID: 'msg_paused_controls', ordinal: 0 };
const sentMarker = 'msg_paused_control_flood';

for (const action of ['interrupt turn', 'stop subagent'] as const) {
  test(`${action} returns before the paused reader can receive the native terminal`, async () => {
    const target = action === 'interrupt turn' ? root : child;
    const transport = createTransport({ after(event) {
      if (event.type !== 'session.text.started') return [];
      return Array.from('abcdefghijkl', (delta) => ({ type: 'session.text.delta', data: { ...part, delta } }));
    } });
    const harness = await createIngressHarness({ interruptSettleMs: 2_000, events: [[...openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: child, parentID: root, title: 'Count slowly' } } },
      { event: { type: 'session.execution.started', data: { sessionID: child } } },
      { event: { type: 'session.text.started', data: part } },
      { event: { type: 'session.inbox.delivered', data: { sessionID: root, inboxID: sentMarker } } },
    ]).slice(0, -1), { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: target } } },
    ...(target === child ? [{ event: { type: 'session.execution.succeeded', data: { sessionID: root } } }] : [])]] },
    { limits: { maximumItems: 6 }, native: true, options: { fetch: transport.fetch } });
    try {
      const session = await harness.createSession();
      const execution = session.startTurn(openCodeTurn('Count'));
      const outputs = execution.outputs[Symbol.asyncIterator]();
      let collaborationId: AgentCollaborationId | undefined;
      const events: AgentEvent[] = [];
      const control = new AbortController();
      try {
        for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
          if (next.value.kind !== 'event') continue;
          const event = next.value.event;
          events.push(event);
          if (event.type === 'collaboration.updated') collaborationId = event.payload.node.collaborationId;
          if (event.type === 'item.started') break;
        }
        await until(() => harness.server.requests().some((entry) => entry.inboxID === sentMarker), 'OpenCode to send the paused backlog');
        const stop = async () => {
          if (action === 'interrupt turn') {
            assert.ok(session.interruption.kind === 'supported');
            return session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested', signal: control.signal });
          }
          assert.ok(session.collaboration.kind === 'supported' && collaborationId);
          return session.collaboration.controlCollaboration({ control: { action: 'stop', collaborationId, reason: 'user_requested' }, signal: control.signal });
        };
        const outcome = await Promise.race([
          stop().catch((error: unknown) => error instanceof Error && 'reasonCode' in error ? error.reasonCode : error),
          delay(1_150, 'still waiting'),
        ]);
        assert.deepEqual(outcome, action === 'interrupt turn' ? { status: 'accepted' } : 'opencode_collaboration_stop_unconfirmed');
        for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
          if (next.value.kind === 'event') events.push(next.value.event);
        }
        assert.equal(ofType(events, 'content.delta').map((event) => event.payload.delta).join(''), 'abcdefghijkl');
        assert.deepEqual(ofType(events, 'turn.completed').map((event) => event.payload.outcome),
          [action === 'interrupt turn' ? 'canceled' : 'completed']);
        if (target === child) {
          const childNodes = ofType(events, 'collaboration.updated').filter((event) => event.payload.node.collaborationId === collaborationId);
          assert.equal(childNodes.at(-1)?.payload.node.status, 'canceled');
        }
        const path = `/api/session/${target}/interrupt`;
        assert.deepEqual(harness.server.requests().filter((entry) => entry.path === path).map((entry) => entry.method), ['POST']);
      } finally {
        control.abort();
        await outputs.return?.();
      }
    } finally {
      await harness.dispose();
    }
  });
}


test('canceling a compaction at the frame bound leaves its late evidence and child frames readable', async () => {
  const inboxID = 'msg_paused_compaction';
  const signal = new AbortController();
  const childPart = { ...part, sessionID: child };
  const transport = createTransport({ after(event) {
    if (event.type !== 'session.compaction.started') return [];
    return Array.from('abcdefghijkl', (delta) => ({ type: 'session.text.delta', data: { ...childPart, delta } }));
  } });
  const harness = await createIngressHarness({ events: [[
    ...openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: child, parentID: root, title: 'Count slowly' } } },
      { event: { type: 'session.execution.started', data: { sessionID: child } } },
      { event: { type: 'session.text.started', data: childPart } },
    ], 'msg_before_paused_compaction'),
    { gate: 'compact', event: { type: 'session.inbox.enqueued', data: { sessionID: root, inboxID, item: { type: 'compaction' } } } },
    { event: { type: 'session.execution.started', data: { sessionID: root } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID: root, inboxID } } },
    { event: { type: 'session.compaction.started', data: { sessionID: root, reason: 'manual', inputID: inboxID } } },
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: root } } },
    ...openCodeSyntheticTurn([], 'msg_after_paused_compaction'),
  ]] }, { limits: { maximumItems: 6 }, options: { fetch: transport.fetch } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Delegate'));
    assert.ok(session.operations.kind === 'supported');
    const operation = Promise.resolve(session.operations.invokeOperation({
      observationTurnId: parseAgentTurnId('compact-at-bound'),
      invocation: { invocationId: parseAgentOperationInvocationId('compact-at-bound'), operationId: parseAgentOperationId('compact-session'),
        expectedRevision: 1, values: [] }, signal: signal.signal,
      // The application cancels once the subagent's frames have filled ingress behind the compaction's start and reading stopped.
      onOutput: async (output) => {
        if (output.kind !== 'event' || output.event.type !== 'item.started') return;
        const read = () => transport.events.filter((event) => typeof event === 'object' && event !== null && 'data' in event
          && (event.data as { sessionID?: unknown }).sessionID === child).length;
        for (let seen = -1; seen !== read() || seen <= 0;) {
          seen = read();
          await delay(300);
        }
        signal.abort();
      },
    }));
    const canceled = new Promise((resolve) => { signal.signal.addEventListener('abort', resolve, { once: true }); });
    assert.deepEqual(await Promise.race([operation, canceled.then(() => delay(1_150, 'still waiting'))]),
      { invocationId: 'compact-at-bound', status: 'accepted' });
    const events = await runOpenCodeTurn(session, openCodeTurn('Continue', '2'));
    assert.equal(ofType(events, 'content.delta').map((event) => event.payload.delta).join(''), 'abcdefghijkl');
    assert.deepEqual(ofType(events, 'turn.completed').map((event) => event.payload.outcome), ['completed']);
    const writes = harness.server.requests().filter((entry) => entry.method === 'DELETE'
      || (entry.method === 'POST' && String(entry.path).endsWith('/interrupt')));
    assert.deepEqual(writes.map((entry) => [entry.method, entry.path]), [['POST', `/api/session/${root}/interrupt`]]);
  } finally {
    signal.abort();
    await harness.dispose();
  }
});
