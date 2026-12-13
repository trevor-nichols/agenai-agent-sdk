// ------------------------------------------------------------------------------------------------
//                turnStartTeardown.test.ts - What Codex sends around a turn's start reaches the application however the turn ends - Dependencies: turnStartScript
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import {
  SPAWNING_TURN,
  at,
  childDelta,
  childMessage,
  childText,
  eventsOf,
  exitAfter,
  playStarts,
  receipt,
  refusal,
  shape,
  type TurnReply,
} from './support/turnStartScript.js';

const FINISHING_TURN: TurnReply = ({ id, threadId }) => [
  receipt(id, 'turn-start-3'),
  turnStarted(threadId, 'turn-start-3'),
  childDelta('gamma.'),
  childMessage('item/completed', 'Alpha beta gamma.'),
  turnCompleted(threadId, 'turn-start-3'),
];

const WARNING = { method: 'configWarning', params: { summary: 'A skill is disabled.' } } as const;

test('a subagent\'s text Codex sends after a turn it ended before its receipt reaches the next turn once and in order', async () => {
  const turns = await playStarts([SPAWNING_TURN('Alpha '), ({ id, threadId }) => [
    turnStarted(threadId, 'turn-start-2'), childDelta('beta '), turnCompleted(threadId, 'turn-start-2'), childDelta('gamma '), receipt(id, 'turn-start-2'),
  ], ({ id, threadId }) => [
    receipt(id, 'turn-start-3'),
    turnStarted(threadId, 'turn-start-3'),
    childDelta('delta.'),
    childMessage('item/completed', 'Alpha beta gamma delta.'),
    turnCompleted(threadId, 'turn-start-3'),
  ]]);
  assert.deepEqual(shape(turns[1]!), ['turn.started', 'delta "beta "', 'turn.completed']);
  assert.equal(childText(turns), 'Alpha beta gamma delta.');
  assert.deepEqual(shape(turns[2]!), ['turn.started', 'delta "gamma "', 'delta "delta."', 'item.completed child-message-start completed', 'turn.completed']);
});

test('after Codex refuses a start, the application receives the refusal and the session takes no further turn', async () => {
  const turns = await playStarts([SPAWNING_TURN('Alpha '), ({ id }) => [childDelta('beta '), refusal(id)], FINISHING_TURN]);
  assert.match(String(turns[1]!.error), /refused/u);
  assert.deepEqual(shape(turns[1]!), []);
  assert.equal((turns[2]!.error as { code?: unknown }).code, 'session_unusable');
});

test('a turn Codex leaves after its receipt but before turn/started publishes what it sent: its start, its warning, a subagent\'s text, then their closure', async () => {
  const turns = await playStarts([SPAWNING_TURN('Alpha '), ({ id, codex }) => exitAfter(codex, [receipt(id, 'turn-start-2'), WARNING, childDelta('beta ')])]);
  assert.match(String(turns[1]!.error), /exit|closed/u);
  assert.deepEqual(shape(turns[1]!), ['turn.started', 'runtime.warning', 'delta "beta "', 'item.completed child-message-start failed']);
  assert.equal(childText(turns), 'Alpha beta ');
});

test('a turn a mapping failure ends publishes its usage settlement before the failure, the last output the session gives', async () => {
  const usage = (threadId: string) => at(threadId, 'turn-start-1', 'thread/tokenUsage/updated', { tokenUsage: {
    total: { totalTokens: 42, inputTokens: 30, cachedInputTokens: 0, outputTokens: 12, reasoningOutputTokens: 0 },
    last: { totalTokens: 42, inputTokens: 30, cachedInputTokens: 0, outputTokens: 12, reasoningOutputTokens: 0 },
    modelContextWindow: 1_000,
  } });
  const turns = await playStarts([
    ({ id, threadId }) => [receipt(id, 'turn-start-1'), turnStarted(threadId, 'turn-start-1'), usage(threadId), at(threadId, 'turn-start-1', 'item/completed', {
      item: { type: 'commandExecution', id: 'command-start', command: 'ls', cwd: '/', status: 'completed', exitCode: 'one', commandActions: [] },
    })],
  ]);
  assert.match(String(turns[0]!.error), /recorded shape/u);
  const coverage = eventsOf(turns[0]!).flatMap((event) => event.type !== 'usage.observed' ? []
    : [event.payload.measurement.kind === 'snapshot' ? event.payload.measurement.coverage : event.payload.measurement]);
  assert.deepEqual(coverage, [{ kind: 'complete' }, { kind: 'partial', reasons: ['observation_interrupted'] }]);
});
