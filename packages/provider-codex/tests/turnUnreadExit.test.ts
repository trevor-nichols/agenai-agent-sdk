// ------------------------------------------------------------------------------------------------
//                turnUnreadExit.test.ts - What the application receives from a turn it stopped reading - Dependencies: turnStartScript
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { PLANTED_CREDENTIALS } from './support/displayPlanting.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { at, playStarts, receipt, shape, type TurnReply } from './support/turnStartScript.js';

/** The start of a configured credential, which the guard holds until the message's later text or outcome. */
const HELD = PLANTED_CREDENTIALS.accessToken.slice(0, 18);

const HOLDING_TURN: TurnReply = ({ id, threadId }) => [
  receipt(id, 'turn-start-1'),
  turnStarted(threadId, 'turn-start-1'),
  at(threadId, 'turn-start-1', 'item/started', { item: { type: 'agentMessage', id: 'message-held', text: '', phase: 'commentary' } }),
  at(threadId, 'turn-start-1', 'item/agentMessage/delta', { itemId: 'message-held', delta: `Remember ${HELD}` }),
];
const NEXT_TURN: TurnReply = ({ id, threadId }) => [
  receipt(id, 'turn-start-2'),
  turnStarted(threadId, 'turn-start-2'),
  turnCompleted(threadId, 'turn-start-2'),
];

/** How the turn ends for its reader: it returned the outputs itself, or the runtime ended them with the abort. */
const UNREAD = { leave: undefined, cancel: 'AbortError: The agent operation was aborted.' } as const;

for (const how of ['leave', 'cancel'] as const) {
  test(`a turn whose ${how === 'leave' ? 'reader left' : 'signal was aborted'} while it held text ends there, and the session takes no further turn`, async () => {
    const turns = await playStarts([HOLDING_TURN, NEXT_TURN], [{ how, at: (event) => event.type === 'content.delta' }]);

    assert.deepEqual(shape(turns[0]!), ['turn.started', 'item.started message-held in_progress', 'delta "Remember "']);
    assert.equal(turns[0]!.error === undefined ? undefined : String(turns[0]!.error), UNREAD[how]);
    assert.deepEqual(shape(turns[1]!), []);
    assert.match(String((turns[1]!.error as { code?: unknown }).code), /^session_(closed|unusable)$/u);
  });
}
