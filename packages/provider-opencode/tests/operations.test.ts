// ------------------------------------------------------------------------------------------------
//                operations.test.ts - OpenCode's own compaction and steering through the public driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, select } from './support/harness.js';

test('compacting asks OpenCode to compact its own session and reports its compaction and usage', async () => {
  const harness = await createOpenCodeHarness({ events: ['compaction'] });
  try {
    const session = await harness.createSession();
    assert.equal(session.operations.kind, 'supported');
    if (session.operations.kind !== 'supported') return;
    const outputs: AgentProviderOutput[] = [];
    const result = await session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact-observation'),
      onOutput: (output) => { outputs.push(output); },
    });
    const summary = readOpenCodeRecording('compaction').find(({ event }) => event.type === 'session.compaction.ended')?.event.data.text;
    assert.deepEqual(result, { invocationId: 'compact-1', status: 'completed', outputText: summary });
    const compact = harness.requests().filter((entry) => entry.path === `/api/session/${OPENCODE_TEST_SESSION}/compact`);
    assert.deepEqual(compact.map((entry) => entry.method), ['POST']);
    assert.match(compact[0]!.body.id, /^msg_[a-z0-9]+$/iu);
    const items = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'item.completed' ? [output.event.payload] : []);
    assert.deepEqual(items.map((item) => [item.itemKind, item.status, item.itemKind === 'context_compaction' && item.details?.trigger]),
      [['context_compaction', 'completed', 'manual']]);
    assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'usage.observed'));
  } finally {
    await harness.dispose();
  }
});

test('a compaction whose events stop mid-way completes its item as failed before the operation fails', async () => {
  const sessionID = OPENCODE_TEST_SESSION;
  const inboxID = 'msg_compaction_stopped';
  const harness = await createOpenCodeHarness({ events: [[
    { gate: 'compact', event: { type: 'session.inbox.enqueued', data: { inboxID, sessionID, item: { type: 'compaction' } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID } } },
    { event: { type: 'session.compaction.started', data: { sessionID, reason: 'manual', inputID: inboxID } } },
    { dropStream: true },
  ]] });
  try {
    const session = await harness.createSession();
    assert.equal(session.operations.kind, 'supported');
    if (session.operations.kind !== 'supported') return;
    const outputs: AgentProviderOutput[] = [];
    await assert.rejects(Promise.resolve(session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact-observation'),
      onOutput: (output) => { outputs.push(output); },
    })));
    const items = outputs.flatMap((output) => output.kind === 'event' && (output.event.type === 'item.started' || output.event.type === 'item.completed')
      ? [[output.event.type, output.event.payload.itemKind, output.event.payload.status, output.event.payload.itemId]] : []);
    assert.deepEqual(items.map((item) => item.slice(0, 3)),
      [['item.started', 'context_compaction', 'in_progress'], ['item.completed', 'context_compaction', 'failed']]);
    assert.equal(items[0]![3], items[1]![3]);
  } finally {
    await harness.dispose();
  }
});

test('steering a running turn sends OpenCode a steer delivery into the same session', async () => {
  // OpenCode takes the steer into the running turn.
  const harness = await createOpenCodeHarness({ steered: true, events: [openCodeSyntheticTurn([
    { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID: OPENCODE_TEST_SESSION, inboxID: 'msg_peer_steer', item: { type: 'user' } } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID: OPENCODE_TEST_SESSION, inboxID: 'msg_peer_steer' } } },
  ])] });
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Work'));
    let steered = false;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (!steered && output.event.type === 'turn.started' && session.steering.kind === 'supported') {
        steered = true;
        assert.deepEqual(await session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Also run the tests' }] }),
          { status: 'delivered' });
      }
      if (output.event.type === 'request.opened') await execution.resolveRequest({ resolution: select(output.event.payload.request, 'once') });
    }
    assert.ok(steered);
    const prompts = harness.requests().filter((entry) => entry.path === `/api/session/${OPENCODE_TEST_SESSION}/prompt`).map((entry) => entry.body);
    const steer = prompts.at(-1);
    assert.deepEqual({ text: steer.text, delivery: steer.delivery }, { text: 'Also run the tests', delivery: 'steer' });
    assert.equal(typeof steer.metadata?.agenaiSubmission, 'string');
    assert.notEqual(steer.metadata.agenaiSubmission, prompts[0].metadata?.agenaiSubmission);
  } finally {
    await harness.dispose();
  }
});

test('a compaction starts and completes one item, with the identity of its start', async () => {
  const manual = await createOpenCodeHarness({ events: ['compaction'] });
  try {
    const session = await manual.createSession();
    assert.equal(session.operations.kind, 'supported');
    if (session.operations.kind !== 'supported') return;
    const outputs: AgentProviderOutput[] = [];
    await session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact-observation'),
      onOutput: (output) => { outputs.push(output); },
    });
    const items = outputs.flatMap((output) => output.kind === 'event' && (output.event.type === 'item.started' || output.event.type === 'item.completed')
      && output.event.payload.itemKind === 'context_compaction' ? [[output.event.type, output.event.payload.itemId]] : []);
    assert.equal(items.length, 2);
    assert.deepEqual(items.map(([type]) => type), ['item.started', 'item.completed']);
    assert.equal(items[0]![1], items[1]![1], 'the start and the end name one item');
  } finally {
    await manual.dispose();
  }
  const sessionID = OPENCODE_TEST_SESSION;
  const automatic = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.compaction.started', data: { sessionID, reason: 'auto', inputID: 'msg_auto_compaction' } } },
    { event: { type: 'session.compaction.ended', data: { sessionID, reason: 'auto' } } },
  ])] });
  try {
    const events = await runOpenCodeTurn(await automatic.createSession(), openCodeTurn('Work'));
    const started = ofType(events, 'item.started').filter((event) => event.payload.itemKind === 'context_compaction');
    const completed = ofType(events, 'item.completed').filter((event) => event.payload.itemKind === 'context_compaction');
    assert.deepEqual([started.length, completed.length], [1, 1]);
    assert.equal(started[0]!.payload.itemId, completed[0]!.payload.itemId);
    assert.equal(completed[0]!.payload.itemKind === 'context_compaction' && completed[0]!.payload.details?.trigger, 'automatic');
  } finally {
    await automatic.dispose();
  }
});

test('a request a subagent opens during a compaction stays pending in OpenCode and the next turn shows it with every option', { timeout: 30_000 }, async () => {
  const sessionID = OPENCODE_TEST_SESSION;
  const child = 'ses_compaction_child01';
  const inboxID = 'msg_compaction_waits';
  const asked = { type: 'permission.asked', data: { id: 'per_during_compaction', sessionID: child, action: 'bash', resources: ['ls'], save: ['ls *'],
    source: { type: 'tool', messageID: 'msg_child', id: 'call_child' } } };
  // The subagent began in the turn before; its question arrives while OpenCode compacts the parent.
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: child, parentID: sessionID, title: 'Subagent' } } }], 'msg_turn_before'), [
    { gate: 'compact', event: { type: 'session.inbox.enqueued', data: { inboxID, sessionID, item: { type: 'compaction' } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID } } },
    { event: { type: 'session.compaction.started', data: { sessionID, reason: 'manual', inputID: inboxID } } },
    { event: asked },
    { event: { type: 'session.compaction.ended', data: { sessionID, reason: 'manual', text: 'Summary' } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
  ], openCodeSyntheticTurn([])] });
  try {
    const session = await harness.createSession();
    if (session.operations.kind !== 'supported') assert.fail('operations are offered');
    await runOpenCodeTurn(session, openCodeTurn('Delegate', '1'));
    const result = await session.operations.invokeOperation({ observationTurnId: parseAgentTurnId('compact-observation'),
      invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] } });
    assert.equal(result.status, 'completed');
    const replies = () => harness.requests().filter((entry) => String(entry.path).includes('/permission/per_during_compaction/reply')).map((entry) => entry.body);
    assert.deepEqual(replies(), [], 'the compaction answers nothing');
    const shown: string[][] = [];
    await runOpenCodeTurn(session, openCodeTurn('Next', '2'), (request) => {
      if (request.requestKind === 'approval') shown.push(request.options.map((option) => option.optionId));
      return select(request, 'once');
    });
    assert.deepEqual(shown, [['once', 'always', 'reject']]);
    assert.deepEqual(replies(), [{ decision: 'once' }]);
  } finally {
    await harness.dispose();
  }
});
