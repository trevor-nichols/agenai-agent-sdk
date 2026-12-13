// ------------------------------------------------------------------------------------------------
//                heldHandoff.test.ts - A frame held during a refresh is never lost when its reader detaches (items 3, 4, 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeTurn } from './support/harness.js';
import { streamedItems } from './support/publishedView.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_handoff_subagent0001';
const part = { sessionID: CHILD, assistantMessageID: 'msg_handoff_child0001', ordinal: 0 };
const delta = (text: string): OpenCodeRecordedEvent => ({ event: { type: 'session.text.delta', data: { ...part, delta: text } } });

function turn(inbox: string, body: readonly OpenCodeRecordedEvent[], ended: boolean): readonly OpenCodeRecordedEvent[] {
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: inbox, sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: inbox } } },
    ...body,
    ...(ended ? [{ event: { type: 'session.execution.succeeded', data: { sessionID } } }] : []),
  ];
}

test('a child\'s text held while a refresh is in flight, behind its parent turn\'s end, reaches the next turn in order: nothing '
  + 'OpenCode sent is lost when the reader that held it detaches', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({
    reloadedConfigReads: Array.from({ length: 8 }, () => ({ delayMs: 600_000 })),
    events: [[
      ...turn('msg_handoff_first', [
        { event: { type: 'session.created', data: { sessionID: CHILD, parentID: sessionID, title: 'Explore the code' } } },
        { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
        { event: { type: 'session.text.started', data: part } },
        delta('Alpha '),
        // The text is published before OpenCode reloads its configuration.
        { pauseMs: 300 } as never,
        { event: { type: 'config.updated', data: {} } },
        { event: { type: 'session.execution.succeeded', data: { sessionID } } },
        delta('beta '),
      ], false),
      ...turn('msg_handoff_second', [
        delta('gamma'),
        { event: { type: 'session.text.ended', data: { ...part, text: 'Alpha beta gamma' } } },
        { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
      ], true),
    ]],
  } as never, { options: { limits: { requestTimeoutMs: 1_000 } } });
  try {
    const session = await harness.createSession();
    const first = streamedItems((await collectOpenCodeTurn(session, openCodeTurn('Delegate', '1'))).outputs);
    const second = streamedItems((await collectOpenCodeTurn(session, openCodeTurn('Continue', '2'))).outputs);
    assert.deepEqual(first, ['Alpha ']);
    assert.deepEqual(second, ['beta gamma']);
  } finally {
    await harness.dispose();
  }
});
