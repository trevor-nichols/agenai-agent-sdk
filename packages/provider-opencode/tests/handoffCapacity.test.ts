// ------------------------------------------------------------------------------------------------
//                handoffCapacity.test.ts - Frames handed from one reader to the next take no ingress slots (items 4, 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeTurn, until } from './support/harness.js';
import { streamedItems } from './support/publishedView.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_capacity_subagent001';
/** A session OpenCode does not know: the router looks it up as the frame arrives, which proves arrival kept reading. */
const MARKER = 'ses_capacity_read_marker';
const part = { sessionID: CHILD, assistantMessageID: 'msg_capacity_child0001', ordinal: 0 };
const delta = (text: string): OpenCodeRecordedEvent => ({ event: { type: 'session.text.delta', data: { ...part, delta: text } } });
const words = Array.from({ length: 12 }, (_, index) => `w${index} `);

function turn(inbox: string, body: readonly OpenCodeRecordedEvent[], ended: boolean): readonly OpenCodeRecordedEvent[] {
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: inbox, sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: inbox } } },
    ...body,
    ...(ended ? [{ event: { type: 'session.execution.succeeded', data: { sessionID } } }] : []),
  ];
}

test('with eight ingress slots, twelve child frames held behind the parent turn\'s end are handed to the next reader without taking '
  + 'slots: a frame arriving between turns is read at once, its ancestry looked up before the next turn starts', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({
    reloadedConfigReads: Array.from({ length: 8 }, () => ({ delayMs: 600_000 })),
    events: [[
      ...turn('msg_capacity_first', [
        { event: { type: 'session.created', data: { sessionID: CHILD, parentID: sessionID, title: 'Explore the code' } } },
        { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
        { event: { type: 'session.text.started', data: part } },
        delta('Alpha '),
        { pauseMs: 300 } as never,
        { event: { type: 'config.updated', data: {} } },
        { event: { type: 'session.execution.succeeded', data: { sessionID } } },
        ...words.map(delta),
        // Past the hold's bound: the first turn has ended and its reader detached.
        { pauseMs: 2_000 } as never,
        delta('omega'),
        { event: { type: 'session.step.started', data: { sessionID: MARKER, index: 0 } } },
      ], false),
      ...turn('msg_capacity_second', [
        { event: { type: 'session.text.ended', data: { ...part, text: `Alpha ${words.join('')}omega` } } },
        { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
      ], true),
    ]],
  } as never, { options: { limits: { requestTimeoutMs: 1_000 } }, ingressLimits: { maximumItems: 8 } });
  try {
    const session = await harness.createSession();
    assert.deepEqual(streamedItems((await collectOpenCodeTurn(session, openCodeTurn('Delegate', '1'))).outputs), ['Alpha ']);
    await until(() => harness.requests().some((entry) => entry.path === `/api/session/${MARKER}`), 'the frame read between turns');
    assert.deepEqual(streamedItems((await collectOpenCodeTurn(session, openCodeTurn('Continue', '2'))).outputs), [`${words.join('')}omega`]);
  } finally {
    await harness.dispose();
  }
});
