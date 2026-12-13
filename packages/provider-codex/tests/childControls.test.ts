// ------------------------------------------------------------------------------------------------
//                childControls.test.ts - A subagent's request is cancelled under its own id and reported with its own refs - Dependencies: subagentTurn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import { CHILD_APPROVAL, opened, parentTurn, sentRequest, SPAWN_CHILD } from './support/subagentTurn.js';

const ingested = () => new Promise<void>((resolve) => setTimeout(resolve, 25));
const interrupted = { method: 'turn/completed', params: { threadId: 'thread-parent', turn: { id: 'turn-parent', items: [], status: 'interrupted' } } };
const sessionTraffic = (sent: readonly unknown[]) => sent.flatMap((message) => {
  const record = message as { method?: string; id?: unknown; params?: Record<string, unknown> };
  return record.method === 'turn/interrupt' || record.method === 'turn/steer' ? [[record.method, record.params?.threadId, record.params?.turnId]] : [];
});
const refsOf = (events: readonly AgentEvent[], type: AgentEvent['type']) => events.flatMap((event) => event.type === type ? [event.providerRefs] : []);

test("interrupting the parent turn interrupts the parent thread only; Codex's turn end cancels the subagent's request under its own id", async (t) => {
  const turn = await parentTurn(t, [SPAWN_CHILD, CHILD_APPROVAL]);
  const events = await turn.read();
  const [request] = opened(events);
  assert.equal(request?.providerRefs?.requestId, 'child-approval');

  const interruption = Promise.resolve(turn.session.interruption.kind === 'supported'
    && turn.session.interruption.interruptTurn({ turnId: parseAgentTurnId('codex-subagent-request-turn'), reason: 'user_requested' }));
  const sent = await sentRequest(turn.codex, 'turn/interrupt');
  turn.push({ id: sent.id, result: {} });
  // An acknowledged interrupt settles nothing: the turn and its requests end with Codex's own turn end.
  await ingested();
  assert.deepEqual(turn.answers(), []);
  turn.push(interrupted);
  await ingested();

  assert.deepEqual(sessionTraffic(turn.codex.sentMessages), [['turn/interrupt', 'thread-parent', 'turn-parent']]);
  assert.deepEqual(turn.answers(), [{ id: 'child-approval', result: { decision: 'decline' } }]);
  const rest = await turn.read();
  assert.deepEqual(refsOf(rest, 'request.unavailable'), refsOf(events, 'request.opened'));
  assert.deepEqual(refsOf(rest, 'request.unavailable').map((refs) => [refs?.conversationId, refs?.turnId, refs?.requestId]),
    [['thread-child', 'turn-child', 'child-approval']]);
  const ending = rest.at(-1);
  assert.equal(ending?.type === 'turn.completed' && ending.payload.outcome, 'canceled');
  await interruption;
});
