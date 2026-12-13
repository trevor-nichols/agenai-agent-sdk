// ------------------------------------------------------------------------------------------------
//                collaborationAncestry.test.ts - A subagent's node names a live parent node, published first
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeResumableSession, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_collab_child0000001';
const GRANDCHILD = 'ses_collab_grandchild01';

function turn(inbox: string, body: readonly OpenCodeRecordedEvent[]): readonly OpenCodeRecordedEvent[] {
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: inbox, sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: inbox } } },
    ...body,
    { event: { type: 'session.execution.succeeded', data: { sessionID } } },
  ];
}

/** Each collaboration update in order, as `[title, status, parent's title]`. */
function updates(events: readonly AgentEvent[]): readonly (readonly [string, string, string | null])[] {
  const titles = new Map<string, string>();
  return ofType(events, 'collaboration.updated').map(({ payload: { node } }) => {
    titles.set(node.collaborationId, node.title);
    return [node.title, node.status, node.parentCollaborationId === undefined ? null : titles.get(node.parentCollaborationId) ?? 'unpublished'] as const;
  });
}

test('a restored grandchild that runs before its parent says anything is published under its parent', async () => {
  const harness = await createOpenCodeHarness({
    sessions: {
      ...openCodeResumableSession(),
      [CHILD]: { id: CHILD, parentID: sessionID, title: 'Child' },
      [GRANDCHILD]: { id: GRANDCHILD, parentID: CHILD, title: 'Grandchild' },
    },
    events: [turn('msg_collab_resumed', [
      { event: { type: 'session.execution.started', data: { sessionID: GRANDCHILD } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID: GRANDCHILD } } },
    ])],
  });
  try {
    const events = await runOpenCodeTurn(await harness.resumeSession(), openCodeTurn('Continue'));
    assert.deepEqual(updates(events), [['Child', 'running', null], ['Grandchild', 'running', 'Child'], ['Grandchild', 'completed', 'Child']]);
  } finally {
    await harness.dispose();
  }
});

test('a subagent whose parent\'s last execution ended joins a new execution of that parent', async () => {
  const harness = await createOpenCodeHarness({ events: [[
    ...turn('msg_collab_first', [
      { event: { type: 'session.created', data: { sessionID: CHILD, parentID: sessionID, title: 'Child' } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
    ]),
    ...turn('msg_collab_second', [
      { event: { type: 'session.created', data: { sessionID: GRANDCHILD, parentID: CHILD, title: 'Grandchild' } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID: GRANDCHILD } } },
    ]),
  ]] });
  try {
    const session = await harness.createSession();
    assert.deepEqual(updates(await runOpenCodeTurn(session, openCodeTurn('Delegate', '1'))), [['Child', 'running', null], ['Child', 'completed', null]]);
    const second = ofType(await runOpenCodeTurn(session, openCodeTurn('Delegate again', '2')), 'collaboration.updated').map((event) => event.payload.node);
    assert.deepEqual(second.map((node) => [node.title, node.status]), [['Child', 'running'], ['Grandchild', 'running'], ['Grandchild', 'completed']]);
    assert.equal(second[1]?.parentCollaborationId, second[0]?.collaborationId, 'the grandchild names the running execution of its parent');
  } finally {
    await harness.dispose();
  }
});
