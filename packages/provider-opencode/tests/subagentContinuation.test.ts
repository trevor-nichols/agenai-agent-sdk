// ------------------------------------------------------------------------------------------------
//                subagentContinuation.test.ts - A subagent OpenCode continues after a resume stays in the tree (R4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentCollaborationNode, AgentEvent, AgentTokenCount } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, select } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_continued_subagent0001';
const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } });
const value = (count: AgentTokenCount | undefined) => (count?.kind === 'at_least' ? count.value : count?.kind);

function turn(inbox: string, body: readonly OpenCodeRecordedEvent[]): readonly OpenCodeRecordedEvent[] {
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: inbox, sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: inbox } } },
    ...body,
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
  ];
}

const nodes = (events: readonly AgentEvent[]) => {
  const latest = new Map<string, AgentCollaborationNode>();
  for (const event of ofType(events, 'collaboration.updated')) latest.set(event.payload.node.collaborationId, event.payload.node);
  return [...latest.values()];
};

test('a subagent OpenCode continues after a resume keeps its permissions, usage and collaboration, and its second execution reports its own outcome', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ persistReplay: true, events: [[
    ...turn('msg_first_turn', [
      { event: { type: 'session.created', data: { sessionID: CHILD, parentID: sessionID, title: 'Explore the code' } } },
      { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
      { event: { type: 'session.usage.updated', data: { sessionID: CHILD, tokens: tokens(40, 4) } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
      { event: { type: 'session.usage.updated', data: { sessionID, tokens: tokens(100, 10) } } },
    ]),
    ...turn('msg_second_turn', [
      // OpenCode continues the existing subagent by its sessionID: no `session.created`.
      { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
      { event: { type: 'permission.asked', data: { id: 'per_continued_child', sessionID: CHILD, action: 'shell', resources: ['ls'], save: [] } } },
      { gate: 'permission:per_continued_child', event: { type: 'permission.replied', data: { requestID: 'per_continued_child', sessionID: CHILD } } },
      { event: { type: 'session.usage.updated', data: { sessionID: CHILD, tokens: tokens(60, 6) } } },
      { event: { type: 'session.execution.failed', data: { sessionID: CHILD } } },
      { event: { type: 'session.usage.updated', data: { sessionID, tokens: tokens(110, 11) } } },
    ]),
  ]] });
  try {
    const session = await harness.createSession();
    const first = await runOpenCodeTurn(session, openCodeTurn('Delegate', '1'));
    const [original] = nodes(first);
    assert.deepEqual([original?.status, original?.outcome?.kind], ['completed', 'completed']);
    await session.close({ reason: 'other' });

    const resumed = await harness.resumeSession();
    const second = await runOpenCodeTurn(resumed, openCodeTurn('Continue', '2'), (request) => select(request, 'once'));
    const asked = ofType(second, 'request.opened').map((event) => event.payload.request);
    assert.equal(asked.length, 1, 'the continued subagent\'s permission opens to the application');
    assert.ok(asked[0]?.requestKind === 'approval' && asked[0].prompt.startsWith('An OpenCode subagent asks'));
    assert.deepEqual(harness.requests().filter((entry) => entry.path?.endsWith('/permission/per_continued_child/reply')).map((entry) => entry.body),
      [{ decision: 'once' }]);
    const usage = ofType(second, 'usage.observed').at(-1)?.payload.measurement;
    assert.ok(usage?.kind === 'snapshot');
    assert.deepEqual([value(usage.counters.inputTokens), value(usage.counters.outputTokens)], [10 + 20, 1 + 2],
      'the subagent\'s new tokens over its restored baseline, nothing earlier counted twice');
    const [continued] = nodes(second);
    assert.notEqual(continued?.collaborationId, original?.collaborationId, 'the second execution is a node of its own');
    assert.deepEqual([continued?.status, continued?.outcome?.kind, continued?.title, continued?.objective],
      ['failed', 'failed', 'Explore the code', 'Explore the code'], 'OpenCode\'s own title names every execution of the session');
  } finally {
    await harness.dispose();
  }
});
