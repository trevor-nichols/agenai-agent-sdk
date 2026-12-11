// ------------------------------------------------------------------------------------------------
//                descendantAncestry.test.ts - Resumed subagents stay in the tree, at any depth and through 503s, without waiting past a bound (R4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent, OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, openCodeResumableSession, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, select } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_ancestry_child00001';
const GRANDCHILD = 'ses_ancestry_grandchild1';
const SUBAGENT_ASKS = 'An OpenCode subagent asks for permission to use shell';
/** A session OpenCode has not placed asks as OpenCode itself. */
const UNPLACED_ASKS = 'OpenCode asks for permission to use shell';

function asks(id: string, from: string): readonly OpenCodeRecordedEvent[] {
  return [
    { event: { type: 'permission.asked', data: { id, sessionID: from, action: 'shell', resources: ['ls'], save: [] } } },
    { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID: from } } },
  ];
}

async function resumedTurn(scenario: OpenCodeScriptedScenario, id: string) {
  const harness = await createOpenCodeHarness(scenario);
  try {
    const events = await runOpenCodeTurn(await harness.resumeSession(), openCodeTurn('Continue'), (request) => select(request, 'once'));
    return {
      asked: ofType(events, 'request.opened').map((event) => event.payload.request.prompt),
      replies: harness.requests().filter((entry) => entry.path?.endsWith(`/permission/${id}/reply`)).map((entry) => entry.body.decision),
    };
  } finally {
    await harness.dispose();
  }
}

test('a restored grandchild that asks before its parent has said anything reaches the application', async () => {
  const result = await resumedTurn({ events: [openCodeSyntheticTurn(asks('per_grandchild', GRANDCHILD))], sessions: {
    ...openCodeResumableSession(),
    [CHILD]: { id: CHILD, parentID: sessionID, title: 'Child' },
    [GRANDCHILD]: { id: GRANDCHILD, parentID: CHILD, title: 'Grandchild' },
  } }, 'per_grandchild');
  assert.deepEqual(result, { asked: [`${SUBAGENT_ASKS}: ls`], replies: ['once'] });
});

test('a subagent whose ancestry lookups OpenCode left unanswered four times reaches the application once its wait ends, never refused as foreign', async () => {
  const result = await resumedTurn({ events: [openCodeSyntheticTurn(asks('per_looked_up', CHILD))],
    sessions: { ...openCodeResumableSession(), [CHILD]: { id: CHILD, parentID: sessionID, title: 'Child' } },
    unlisted: [CHILD], sessionLookupFailures: { [CHILD]: 4 } }, 'per_looked_up');
  assert.deepEqual(result, { asked: [`${UNPLACED_ASKS}: ls`], replies: ['once'] }, 'shown after 2 s, before OpenCode answers at about 3.7 s');
});

test('a large buffer of unplaced events keeps its request ordered until OpenCode places the session', async () => {
  const padding = (index: number): OpenCodeRecordedEvent => ({ event: { type: 'session.step.started',
    data: { sessionID: CHILD, index, padding: 'x'.repeat(4_000_000) } } });
  const request: OpenCodeRecordedEvent = { event: { type: 'permission.asked', data: { id: 'per_past_bound', sessionID: CHILD, action: 'shell',
    resources: ['ls'], save: [], metadata: { padding: 'y'.repeat(400_000) } } } };
  const result = await resumedTurn({ events: [openCodeSyntheticTurn([padding(0), padding(1), request,
    { gate: 'permission:per_past_bound', event: { type: 'permission.replied', data: { requestID: 'per_past_bound', sessionID: CHILD } } }])],
    sessions: { ...openCodeResumableSession(), [CHILD]: { id: CHILD, parentID: sessionID, title: 'Child' } },
    unlisted: [CHILD], sessionLookupFailures: { [CHILD]: 1 } }, 'per_past_bound');
  assert.deepEqual(result, { asked: [`${SUBAGENT_ASKS}: ls`], replies: ['once'] });
});
