// ------------------------------------------------------------------------------------------------
//                childCompaction.test.ts - A subagent's work during a compaction operation belongs to the next turn (item 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn } from './support/harness.js';

const ROOT = OPENCODE_TEST_SESSION;
const CHILD = 'ses_child_compaction_0001';
const native = (type: string, data: Readonly<Record<string, unknown>>) => ({ event: { type, data } });

const ended = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'item.completed'
  ? [[event.payload.itemKind, event.payload.status, event.providerRefs?.conversationId]] : []);

test('a subagent\'s work during OpenCode\'s manual compaction never fails the operation and is published by the next turn, its compaction ended by its own end', async () => {
  const inboxID = 'msg_child_compaction';
  const message = { sessionID: CHILD, assistantMessageID: 'msg_child_compaction_text', ordinal: 0 };
  const harness = await createOpenCodeHarness({ events: [[
    { gate: 'compact', event: { type: 'session.inbox.enqueued', data: { inboxID, sessionID: ROOT, item: { type: 'compaction' } } } },
    native('session.execution.started', { sessionID: ROOT }), native('session.inbox.delivered', { sessionID: ROOT, inboxID }),
    native('session.created', { sessionID: CHILD, parentID: ROOT, title: 'Summarize the notes' }),
    native('session.execution.started', { sessionID: CHILD }),
    native('session.text.started', message), native('session.text.delta', { ...message, delta: 'Still summarizing ' }),
    native('session.compaction.started', { sessionID: CHILD, reason: 'auto' }),
    native('session.compaction.started', { sessionID: ROOT, reason: 'manual', inputID: inboxID }),
    native('session.compaction.ended', { sessionID: ROOT, reason: 'manual', text: 'Summary', model: { providerID: 'openai', id: 'gpt-6.1-sol' },
      cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
    native('session.execution.succeeded', { sessionID: ROOT }),
    ...openCodeSyntheticTurn([
      native('session.compaction.ended', { sessionID: CHILD, reason: 'auto', text: 'Child summary', model: { providerID: 'openai', id: 'gpt-6.1-sol' },
        cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
      native('session.text.ended', { ...message, text: 'Still summarizing the notes.' }),
      native('session.execution.succeeded', { sessionID: CHILD }),
    ], 'msg_synthetic0002'),
  ]] });
  try {
    const session = await harness.createSession();
    if (session.operations.kind !== 'supported') return assert.fail('compaction is supported');
    const outputs: AgentProviderOutput[] = [];
    const result = await session.operations.invokeOperation({ observationTurnId: parseAgentTurnId('compact-observation'),
      invocation: { invocationId: parseAgentOperationInvocationId('compact-child'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
      onOutput: (output) => { outputs.push(output); } });
    assert.equal(result.status, 'completed');
    assert.deepEqual(ended(outputs.flatMap((output) => (output.kind === 'event' ? [output.event] : []))), [['context_compaction', 'completed', ROOT]],
      'the operation publishes its own compaction only');
    const turn = await runOpenCodeTurn(session, openCodeTurn('Carry on', '2'));
    assert.deepEqual(ended(turn).filter(([, , conversation]) => conversation === CHILD).sort(),
      [['assistant_message', 'completed', CHILD], ['context_compaction', 'completed', CHILD]].sort());
    const text = turn.flatMap((event) => (event.type === 'content.delta' && event.providerRefs?.conversationId === CHILD ? [event.payload.delta] : [])).join('');
    assert.equal(text, 'Still summarizing the notes.');
  } finally {
    await harness.dispose();
  }
});

test('a subagent\'s compaction still running when a parent turn ends continues in the next turn\'s item, linked, and ends by its own evidence', async () => {
  const harness = await createOpenCodeHarness({ events: [[
    ...openCodeSyntheticTurn([
      native('session.created', { sessionID: CHILD, parentID: ROOT, title: 'Summarize the notes' }),
      native('session.execution.started', { sessionID: CHILD }),
      native('session.compaction.started', { sessionID: CHILD, reason: 'auto' }),
    ]),
    ...openCodeSyntheticTurn([native('session.compaction.failed', { sessionID: CHILD, reason: 'auto', error: { type: 'unknown' } })], 'msg_synthetic0002'),
  ]] });
  try {
    const session = await harness.createSession();
    const events = [...await runOpenCodeTurn(session, openCodeTurn('Start', '1')), ...await runOpenCodeTurn(session, openCodeTurn('Carry on', '2'))];
    const items = events.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'context_compaction'
      ? [[event.payload.status, String(event.providerRefs?.itemId)]] : []);
    assert.equal(items.length, 2);
    assert.deepEqual(items.map(([status]) => status), ['completed', 'failed']);
    assert.equal(items[1]?.[1], `${items[0]?.[1]}:continuation`);
  } finally {
    await harness.dispose();
  }
});
