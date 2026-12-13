// ------------------------------------------------------------------------------------------------
//                nativeEndings.test.ts - No combination of OpenCode's end evidence throws; each ends the turn conservatively (item 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeTurn } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const end = (type: string, data: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent => ({ event: { type, data: { sessionID, ...data } } });

/** OpenCode's framing of one prompt, its delivery and `ending`, with no end of its own. */
function turn(ending: readonly OpenCodeRecordedEvent[]): readonly OpenCodeRecordedEvent[] {
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: 'msg_endings0001', sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
    end('session.execution.started'),
    end('session.inbox.delivered', { inboxID: 'msg_endings0001' }),
    ...ending,
  ];
}

const step = { assistantMessageID: 'msg_endings_step' };
const CASES: readonly Readonly<{ name: string; ending: readonly OpenCodeRecordedEvent[]; outcome: string; reason?: string }>[] = [
  { name: 'an interrupt that carries an error', ending: [end('session.execution.interrupted', { reason: 'user', error: { type: 'aborted', message: 'Stopped' } })],
    outcome: 'canceled', reason: 'aborted' },
  { name: 'an interrupt for a reason the provider does not know', ending: [end('session.execution.interrupted', { reason: 'opencode_future_reason' })],
    outcome: 'canceled' },
  { name: 'a success that carries an error', ending: [end('session.execution.succeeded', { error: { type: 'provider.overloaded', message: 'Retried' } })],
    outcome: 'completed', reason: 'provider.overloaded' },
  { name: 'a failure without an error', ending: [end('session.execution.failed')], outcome: 'failed' },
  { name: 'a failure whose error type is not text', ending: [end('session.execution.failed', { error: { type: 7 } })], outcome: 'failed' },
  { name: 'a step that failed in an execution that succeeded', ending: [end('session.step.started', step),
    end('session.step.failed', { ...step, error: { type: 'aborted', message: 'Step interrupted' } }), end('session.execution.succeeded')], outcome: 'completed' },
  { name: 'an interrupt after a failed step', ending: [end('session.step.started', step),
    end('session.step.failed', { ...step, error: { type: 'aborted', message: 'Step interrupted' } }), end('session.execution.interrupted', { reason: 'user' })],
  outcome: 'canceled' },
];

for (const entry of CASES) {
  test(`${entry.name} ends the turn ${entry.outcome}, keeping OpenCode's error type, and nothing throws`, { timeout: 60_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [turn(entry.ending)] });
    try {
      const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Go'));
      const last = events.at(-1);
      assert.equal(last?.type, 'turn.completed');
      if (last?.type !== 'turn.completed') return;
      assert.deepEqual([last.payload.outcome, last.payload.reason], [entry.outcome, entry.reason]);
    } finally {
      await harness.dispose();
    }
  });
}
