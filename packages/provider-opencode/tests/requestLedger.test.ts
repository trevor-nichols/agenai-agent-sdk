// ------------------------------------------------------------------------------------------------
//                requestLedger.test.ts - Every OpenCode request gets its native answer exactly once (R3)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import {
  createOpenCodeHarness,
  ofType,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
  until,
  type OpenCodeHarness,
} from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const text = { sessionID, assistantMessageID: 'msg_ledger_text', ordinal: 0 };
const step = (index: number): OpenCodeRecordedEvent => ({ event: { type: 'session.step.started', data: { sessionID, index } } });
const asked = (id: string): OpenCodeRecordedEvent => ({ event: { type: 'permission.asked', data: { id, sessionID, action: 'shell', resources: ['ls'], save: [] } } });
/** The scripted server records a delivery when it sends this, so the test knows the events before it were sent. */
const marker = (inboxID: string): OpenCodeRecordedEvent => ({ event: { type: 'session.inbox.delivered', data: { sessionID, inboxID } } });

const replies = (harness: OpenCodeHarness) => harness.requests().filter((entry) => /\/permission\/[^/]+\/reply$/u.test(entry.path ?? ''))
  .map((entry) => [decodeURIComponent(entry.path.split('/').at(-2)), entry.body.decision]);
const sent = (harness: OpenCodeHarness, inboxID: string) => harness.requests().some((entry) => entry.kind === 'delivered' && entry.inboxID === inboxID);

test('every OpenCode request receives the application’s answer or settles during teardown', { timeout: 60_000 }, async (t) => {
  await t.test('ingress backpressure', async () => {
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'session.text.started', data: text } },
      ...Array.from({ length: 4_200 }, (_, index) => step(index)),
      asked('per_flood_crossing'),
      ...Array.from({ length: 20 }, (_, index) => step(4_200 + index)),
      asked('per_flood_later'),
      marker('msg_flood_end'),
      ...['per_flood_crossing', 'per_flood_later'].map((id) => ({
        gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID } },
      })),
    ])] });
    try {
      const session = await harness.createSession();
      const execution = session.startTurn(openCodeTurn('Flood'));
      const outputs = execution.outputs[Symbol.asyncIterator]();
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind === 'event' && next.value.event.type === 'item.started') break;
      }
      await until(() => sent(harness, 'msg_flood_end'), 'OpenCode to finish sending the flood', 2_000);
      assert.deepEqual(replies(harness), []);
      const opened: (string | undefined)[] = [];
      let outcome: string | undefined;
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind !== 'event') continue;
        const { event } = next.value;
        if (event.type === 'turn.completed') outcome = event.payload.outcome;
        if (event.type !== 'request.opened') continue;
        opened.push(event.providerRefs?.requestId);
        assert.equal((await execution.resolveRequest({ resolution: select(event.payload.request, 'once') })).status, 'delivered');
      }
      assert.deepEqual(opened, ['per_flood_crossing', 'per_flood_later']);
      assert.deepEqual(replies(harness), [['per_flood_crossing', 'once'], ['per_flood_later', 'once']]);
      assert.equal(outcome, 'completed');
    } finally {
      await harness.dispose();
    }
  });

  await t.test('shutdown', async () => {
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'session.text.started', data: text } },
      asked('per_queued_at_close'),
      marker('msg_queued_end'),
    ]).slice(0, -1)] });
    try {
      const session = await harness.createSession();
      const outputs = session.startTurn(openCodeTurn('Wait')).outputs[Symbol.asyncIterator]();
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind === 'event' && next.value.event.type === 'item.started') break;
      }
      await until(() => sent(harness, 'msg_queued_end'), 'the queued request');
      await session.close({ reason: 'other' });
      await outputs.return?.();
      assert.deepEqual(replies(harness), [['per_queued_at_close', 'reject']]);
    } finally {
      await harness.dispose();
    }
  });

  await t.test('cascade', async () => {
    const harness = await createOpenCodeHarness({ events: ['nested-subagents-interrupt'], droppedRequests: ['per_1eeb4c04a0012JvqmL0kwIqKOB'] });
    try {
      const session = await harness.createSession();
      const execution = session.startTurn(openCodeTurn('Delegate'));
      const decisions = ['always', 'once'];
      let interrupted: Promise<unknown> | undefined;
      const events = [];
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        events.push(output.event);
        if (output.event.type !== 'request.opened') continue;
        if (decisions.length > 0) await execution.resolveRequest({ resolution: select(output.event.payload.request, decisions.shift()!) });
        else if (session.interruption.kind === 'supported') {
          interrupted = Promise.resolve(session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' }));
        }
      }
      await interrupted;
      await session.close({ reason: 'other' });
      assert.deepEqual(replies(harness).map(([id]) => id), ['per_1eeb45a0e001ECk4nAygvQfqzF', 'per_1eeb45a13001Li5lUAzcckUd1b'],
        'OpenCode dropped the child permission itself, so it gets no answer');
      assert.equal(ofType(events, 'turn.completed').at(-1)?.payload.outcome, 'canceled');
    } finally {
      await harness.dispose();
    }
  });
});

test('a request OpenCode no longer holds at close is settled without an answer', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([asked('per_unknown_at_close')]).slice(0, -1)],
    unknownRequests: ['per_unknown_at_close'] });
  try {
    const session = await harness.createSession();
    const events = runOpenCodeTurn(session, openCodeTurn('Ask'), () => 'skip').catch((error: unknown) => error);
    await until(() => harness.requests().some((entry) => entry.path?.endsWith('/prompt')), 'the prompt');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.close({ reason: 'other' });
    await events;
    assert.equal(replies(harness).length, 1, 'one native reject, whose not-found answer settles it');
  } finally {
    await harness.dispose();
  }
});
