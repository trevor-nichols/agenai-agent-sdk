// ------------------------------------------------------------------------------------------------
//                collaborationControl.test.ts - Steering and stopping an OpenCode subagent through the public driver (D29)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentCollaborationNode } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const child = 'ses_controlled_subagent1';

/** A turn whose subagent runs until OpenCode is asked to steer it, takes the steer, then ends interrupted once OpenCode is asked to interrupt it. */
const TURN = openCodeSyntheticTurn([
  { event: { type: 'session.created', data: { sessionID: child, parentID: sessionID, title: 'Count slowly' } } },
  { event: { type: 'session.execution.started', data: { sessionID: child } } },
  { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID: child, inboxID: 'msg_peer_steer', item: { type: 'user' } } } },
  { event: { type: 'session.inbox.delivered', data: { sessionID: child, inboxID: 'msg_peer_steer' } } },
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: child } } },
]);

test('a running subagent is steered with OpenCode\'s steer delivery, and stopped with its interrupt once OpenCode reports it interrupted', { timeout: 30_000 },
  async () => {
    const harness = await createOpenCodeHarness({ events: [TURN], steered: true });
    try {
      const session = await harness.createSession();
      const collaboration = session.collaboration;
      if (collaboration.kind !== 'supported') assert.fail('collaboration is offered');
      const execution = session.startTurn(openCodeTurn('Delegate'));
      let controls: Promise<readonly AgentCollaborationNode[]> | undefined;
      for await (const output of execution.outputs) {
        if (output.kind !== 'event' || output.event.type !== 'collaboration.updated' || controls) continue;
        const { collaborationId, status } = output.event.payload.node;
        if (status !== 'running') continue;
        // The runtime keeps reading outputs while a control runs; so does this loop.
        controls = (async () => [
          await collaboration.controlCollaboration({ control: { action: 'steer', collaborationId, parts: [{ type: 'text', text: 'Count faster' }] } }),
          await collaboration.controlCollaboration({ control: { action: 'stop', collaborationId, reason: 'user_requested' } }),
        ])();
      }
      const [steered, stopped] = await controls!;
      assert.deepEqual([steered?.status, stopped?.status, stopped?.outcome?.kind], ['running', 'canceled', 'canceled']);
      const writes = harness.requests().filter((entry) => entry.kind === 'request' && entry.method === 'POST' && String(entry.path).startsWith(`/api/session/${child}/`))
        .map((entry) => [entry.path, entry.body?.delivery ?? null, entry.body?.text ?? null]);
      assert.deepEqual(writes, [[`/api/session/${child}/prompt`, 'steer', 'Count faster'], [`/api/session/${child}/interrupt`, null, null]]);
    } finally {
      await harness.dispose();
    }
  });

test('a stop is confirmed from OpenCode\'s own events while the application is not reading the turn', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: child, parentID: sessionID, title: 'Count slowly' } } },
    { event: { type: 'session.execution.started', data: { sessionID: child } } },
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID: child } } },
  ])] });
  try {
    const session = await harness.createSession();
    const collaboration = session.collaboration;
    if (collaboration.kind !== 'supported') assert.fail('collaboration is offered');
    const outputs = session.startTurn(openCodeTurn('Delegate')).outputs[Symbol.asyncIterator]();
    let collaborationId: string | undefined;
    while (collaborationId === undefined) {
      const next = await outputs.next();
      if (next.done) assert.fail('the turn ended before its subagent ran');
      if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated') collaborationId = next.value.event.payload.node.collaborationId;
    }
    const stopped = await collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: collaborationId as never, reason: 'user_requested' } });
    assert.deepEqual([stopped.status, stopped.outcome?.kind], ['canceled', 'canceled']);
    for (let next = await outputs.next(); !next.done; next = await outputs.next());
  } finally {
    await harness.dispose();
  }
});

test('a stop OpenCode answers but whose subagent completes instead fails: canceled is reported only when OpenCode reports it', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: child, parentID: sessionID, title: 'Count slowly' } } },
    { event: { type: 'session.execution.started', data: { sessionID: child } } },
    { gate: 'interrupt', event: { type: 'session.execution.succeeded', data: { sessionID: child } } },
  ])] });
  try {
    const session = await harness.createSession();
    const collaboration = session.collaboration;
    if (collaboration.kind !== 'supported') assert.fail('collaboration is offered');
    const execution = session.startTurn(openCodeTurn('Delegate'));
    let stop: Promise<unknown> | undefined;
    const statuses: string[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'collaboration.updated') continue;
      const { collaborationId, status } = output.event.payload.node;
      statuses.push(status);
      if (stop || status !== 'running') continue;
      stop = Promise.resolve(collaboration.controlCollaboration({ control: { action: 'stop', collaborationId, reason: 'user_requested' } }))
        .then(() => 'reported', (error: unknown) => error);
    }
    // OpenCode's own answer, that the subagent finished first; not a provider contract violation.
    assert.equal(((await stop) as { cause?: { reasonCode?: string } }).cause?.reasonCode, 'opencode_collaboration_stop_settled_otherwise');
    assert.deepEqual(statuses, ['running', 'completed']);
  } finally {
    await harness.dispose();
  }
});

test('a stop whose subagent OpenCode reports completed fails while the application is not reading, never reported canceled', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: child, parentID: sessionID, title: 'Count slowly' } } },
    { event: { type: 'session.execution.started', data: { sessionID: child } } },
    { gate: 'interrupt', event: { type: 'session.execution.succeeded', data: { sessionID: child } } },
  ])] });
  try {
    const session = await harness.createSession();
    const collaboration = session.collaboration;
    if (collaboration.kind !== 'supported') assert.fail('collaboration is offered');
    const outputs = session.startTurn(openCodeTurn('Delegate')).outputs[Symbol.asyncIterator]();
    let collaborationId: string | undefined;
    while (collaborationId === undefined) {
      const next = await outputs.next();
      if (next.done) assert.fail('the turn ended before its subagent ran');
      if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated') collaborationId = next.value.event.payload.node.collaborationId;
    }
    const stop = await Promise.resolve(collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: collaborationId as never,
      reason: 'user_requested' } })).then(() => undefined, (error: unknown) => error);
    assert.equal((stop as { cause?: { reasonCode?: string } } | undefined)?.cause?.reasonCode, 'opencode_collaboration_stop_settled_otherwise');
    const statuses: string[] = [];
    for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
      if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated') statuses.push(next.value.event.payload.node.status);
    }
    assert.deepEqual(statuses, ['completed'], 'the node ends as OpenCode reported it');
  } finally {
    await harness.dispose();
  }
});
