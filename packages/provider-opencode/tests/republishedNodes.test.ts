// ------------------------------------------------------------------------------------------------
//                republishedNodes.test.ts - A node state published again comes back exactly so, with no policy call (D33, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentCollaborationNode } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const CHILD = 'ses_republished_child1';
const child = (type: string, data: Readonly<Record<string, unknown>> = {}, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: CHILD, ...data } } });
const call = { id: 'call_republished', assistantMessageID: 'msg_republished' };

test('a stop\'s answer that OpenCode\'s own event repeats is published again exactly as answered, without showing it to the policy again',
  { timeout: 30_000 }, async () => {
    let stopped = false;
    /** The child's progress, title and objective as published: once the stop answered, the policy refuses to see one again. */
    const node = new Set<string>();
    const shownAfterStop: string[] = [];
    const policy: ProviderDisplayPolicy = (value) => {
      if (stopped && node.has(value)) {
        shownAfterStop.push(value);
        throw new Error('the policy saw a re-returned state');
      }
      return value;
    };
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      child('session.created', { parentID: OPENCODE_TEST_SESSION, title: 'Count slowly' }),
      child('session.execution.started'),
      child('session.tool.input.started', { ...call, name: 'read' }),
      child('session.tool.called', { ...call, input: { filePath: 'notes.txt' }, executed: true }),
      child('session.tool.success', { ...call, content: [{ type: 'text', text: 'notes' }], metadata: {}, executed: true }),
      child('session.execution.interrupted', {}, 'interrupt'),
    ])] }, { options: { displayPolicy: policy } });
    try {
      const session = await harness.createSession();
      if (session.collaboration.kind !== 'supported') assert.fail('collaboration is offered');
      const outputs = session.startTurn(openCodeTurn('Delegate')).outputs[Symbol.asyncIterator]();
      let progressed: AgentCollaborationNode | undefined;
      while (progressed === undefined) {
        const next = await outputs.next();
        if (next.done) assert.fail('the turn ended before its subagent made progress');
        if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated' && next.value.event.payload.node.progress) {
          progressed = next.value.event.payload.node;
          for (const text of [progressed.progress, progressed.title, progressed.objective]) if (text) node.add(text);
        }
      }
      // The application stops the child while it is not reading; OpenCode's interrupted event confirms the stop.
      const answer = await session.collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: progressed.collaborationId,
        reason: 'user_requested' } });
      stopped = true;
      const later: AgentCollaborationNode[] = [];
      let outcome: string | undefined;
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind !== 'event') continue;
        const { event } = next.value;
        if (event.type === 'collaboration.updated' && event.payload.node.collaborationId === answer.collaborationId) later.push(event.payload.node);
        if (event.type === 'turn.completed') outcome = event.payload.outcome;
      }
      assert.deepEqual([answer.status, answer.progress], ['canceled', progressed.progress]);
      assert.deepEqual(later, [answer], 'the repeated terminal state is the stop\'s answer, exactly');
      assert.deepEqual(shownAfterStop, []);
      assert.equal(outcome, 'completed');
    } finally {
      await harness.dispose();
    }
  });
