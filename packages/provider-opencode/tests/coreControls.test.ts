// ------------------------------------------------------------------------------------------------
//                coreControls.test.ts - Interrupt and steer results say only what OpenCode answered (D46, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const answering: readonly OpenCodeRecordedEvent[] = [
  ...openCodeSyntheticTurn([{ event: { type: 'session.text.started', data: { sessionID, assistantMessageID: 'msg_controls_text', ordinal: 0 } } }]).slice(0, -1),
  { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } },
];
/**
 * `completed` needs OpenCode's acknowledgment consumed before the execution's end (the end carries no user reason that
 * would name the write), so the end follows the activity read the interrupt makes once it consumed the acknowledgment.
 */
const acknowledgedFirst = { interruptEventsAfterActiveRead: true } as const;

async function untilAnswering(session: AgentProviderSession) {
  const outputs = session.startTurn(openCodeTurn('Work')).outputs[Symbol.asyncIterator]();
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event' && next.value.event.type === 'item.started') return outputs;
  }
  return assert.fail('the turn ended before OpenCode started answering');
}

test('a repeated interrupt joins the first: OpenCode receives one', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ ...acknowledgedFirst, events: [answering] });
  try {
    const session = await harness.createSession();
    const outputs = await untilAnswering(session);
    assert.equal(session.interruption.kind, 'supported');
    if (session.interruption.kind !== 'supported') return;
    const request = { turnId: parseAgentTurnId('1'), reason: 'user_requested' } as const;
    const results = await Promise.all([session.interruption.interruptTurn(request), session.interruption.interruptTurn(request)]);
    assert.deepEqual(results, [{ status: 'completed' }, { status: 'completed' }]);
    for (let next = await outputs.next(); !next.done; next = await outputs.next());
    assert.equal(harness.requests().filter((entry) => entry.path === `/api/session/${sessionID}/interrupt`).length, 1);
  } finally {
    await harness.dispose();
  }
});

test('a fresh interrupt retries immediately after the previous interrupt was refused', async () => {
  let attempts = 0;
  const harness = await createOpenCodeHarness({ ...acknowledgedFirst, events: [answering] }, { options: { fetch(url, init) {
    if (init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/interrupt') && ++attempts === 1) {
      return Promise.resolve(Response.json({ _tag: 'InvalidRequestError' }, { status: 400 }));
    }
    return globalThis.fetch(url, init);
  } } });
  try {
    const session = await harness.createSession();
    const outputs = await untilAnswering(session);
    assert.ok(session.interruption.kind === 'supported');
    const request = { turnId: parseAgentTurnId('1'), reason: 'user_requested' } as const;
    assert.equal((await session.interruption.interruptTurn(request)).status, 'failed');
    assert.equal((await session.interruption.interruptTurn(request)).status, 'completed');
    assert.equal(attempts, 2);
    await outputs.return?.();
  } finally {
    await harness.dispose();
  }
});

test('a steer whose answer was lost is delivery_uncertain: OpenCode may have taken it', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ steered: true, steerResponseLost: true, events: [answering] });
  try {
    const session = await harness.createSession();
    await untilAnswering(session);
    assert.equal(session.steering.kind, 'supported');
    if (session.steering.kind !== 'supported') return;
    const result = await session.steering.steerTurn({ turnId: parseAgentTurnId('1'), parts: [{ type: 'text', text: 'Also this' }] });
    assert.equal(result.status, 'delivery_uncertain');
  } finally {
    await harness.dispose();
  }
});
