// ------------------------------------------------------------------------------------------------
//                answerAtTurnEnd.test.ts - An answer OpenCode takes closes its request alike, whichever OpenCode reports first (D51)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const asked = (id: string) => [
  { event: { type: 'permission.asked', data: { id, sessionID: OPENCODE_TEST_SESSION, action: 'read', resources: ['notes.txt'], save: [] } } },
  { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID: OPENCODE_TEST_SESSION, reply: 'once' } } },
];

/** OpenCode's answer to the reply arrives after its events, the execution's end included, as a slow connection delivers it. */
const lateReplies: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (init?.method === 'POST' && new URL(String(input)).pathname.endsWith('/reply')) await new Promise((resolve) => setTimeout(resolve, 400));
  return response;
};

for (const [name, options] of [['first', {}], ['after the execution ended', { fetch: lateReplies }]] as const) {
  test(`an answer whose receipt arrives ${name} closes its request and resumes the turn before it completes`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(asked('per_answered_late'))] }, { options });
    try {
      // The application keeps reading while its answer is on the way, so OpenCode's events can come first.
      const execution = (await harness.createSession()).startTurn(openCodeTurn('Work'));
      const events: AgentEvent[] = [];
      let answered: Promise<unknown> | undefined;
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        events.push(output.event);
        if (output.event.type !== 'request.opened') continue;
        answered = Promise.resolve(execution.resolveRequest({ resolution: { requestKind: 'approval', requestId: output.event.payload.request.requestId,
          disposition: 'selected', optionId: 'once' as never } }));
      }
      assert.deepEqual(await answered, { status: 'delivered' });
      const tail = events.filter((event) => ['request.opened', 'request.resolved', 'turn.state_changed', 'turn.completed'].includes(event.type))
        .map((event) => event.type === 'turn.state_changed' ? `${event.type}:${event.payload.state}` : event.type);
      assert.deepEqual(tail, ['turn.state_changed:running', 'request.opened', 'turn.state_changed:waiting_for_request',
        'turn.state_changed:running', 'turn.completed']);
    } finally {
      await harness.dispose();
    }
  });
}
