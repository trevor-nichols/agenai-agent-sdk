// ------------------------------------------------------------------------------------------------
//                documentedEvents.test.ts - Retries, another client's prompt cancel, and every documented event type known (D29, D36)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';
import { openCodeDocumentEvents, SURFACE_INVENTORY } from './support/surface.js';

const sessionID = OPENCODE_TEST_SESSION;
const NOW = Date.parse('2026-11-19T12:00:00.000Z');

test('OpenCode\'s scheduled retry of the model call is the turn\'s runtime.retrying, with its status, attempt and delay', async () => {
  const retry = (status: number | undefined, attempt: number) => ({ event: { type: 'session.retry.scheduled', data: { sessionID, assistantMessageID: 'msg_answer',
    attempt, at: NOW + 4_000, error: { type: 'api_error', message: `Too many requests ${OPENCODE_TEST_KEY}`, ...(status ? { status } : {}) } } } });
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([retry(429, 1), retry(529, 2), retry(undefined, 3)])] },
    { options: { now: () => new Date(NOW) } });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(events.filter((event) => event.type === 'runtime.retrying').map((event) => event.payload), [
      ['rate_limited', 1, '429'], ['overloaded', 2, '529'], ['unknown', 3, undefined],
    ].map(([category, attempt, status]) => ({ owner: 'provider', attempt, delayMs: 4_000, error: { category, code: 'opencode_model_call_retrying',
      message: 'OpenCode is retrying the model call.', recovery: { kind: 'none' },
      context: { component: 'provider-opencode', operation: 'opencode.turn', ...(status ? { status } : {}) } } })));
    const end = events.at(-1);
    assert.equal(end?.type === 'turn.completed' ? end.payload.outcome : undefined, 'completed');
  } finally {
    await harness.dispose();
  }
});

test('a prompt another client cancels before OpenCode delivers it ends the turn canceled, not at the stream\'s silence', { timeout: 60_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [[
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: 'msg_cancelled', sessionID, item: { type: 'user' } } } },
    { event: { type: 'session.inbox.cancelled', data: { inboxID: 'msg_other', sessionID } } },
    { event: { type: 'session.inbox.cancelled', data: { inboxID: 'msg_cancelled', sessionID } } },
  ]] }, { options: { limits: { eventSilenceMs: 30_000 } } });
  try {
    const session = await harness.createSession();
    const started = Date.now();
    const end = (await runOpenCodeTurn(session, openCodeTurn('Work'))).at(-1);
    assert.equal(end?.type === 'turn.completed' ? end.payload.outcome : undefined, 'canceled');
    assert.ok(Date.now() - started < 15_000);
  } finally {
    await harness.dispose();
  }
  const other = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([], 'msg_kept')
    .flatMap((item, index) => index === 0 ? [item, { event: { type: 'session.inbox.cancelled', data: { inboxID: 'msg_steer_elsewhere', sessionID } } }] : [item])] });
  try {
    const end = (await runOpenCodeTurn(await other.createSession(), openCodeTurn('Work'))).at(-1);
    assert.equal(end?.type === 'turn.completed' ? end.payload.outcome : undefined, 'completed', 'another entry\'s cancel leaves the turn running');
  } finally {
    await other.dispose();
  }
});

test('every event type OpenCode 2.2.5 documents is one the provider knows: none is reported as unrecognized', { timeout: 30_000 }, async () => {
  const document = JSON.parse(readFileSync(new URL('../fixtures/v2.2.5/openapi.json', import.meta.url), 'utf8'));
  const ignored = openCodeDocumentEvents(document).filter((type) => SURFACE_INVENTORY.events[type]?.status !== 'supported');
  assert.ok(ignored.length > 50);
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([...ignored.map((type) => ({ event: { type, data: { sessionID } } })),
    { event: { type: 'session.hologram.projected', data: { sessionID } } }])] },
  { options: { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) } });
  try {
    const end = (await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'))).at(-1);
    assert.equal(end?.type === 'turn.completed' ? end.payload.outcome : undefined, 'completed');
    await delay(100);
    assert.deepEqual(diagnostics.filter((diagnostic) => diagnostic.reasonCode === 'opencode_event_unrecognized').map((diagnostic) => diagnostic.eventType),
      ['session.hologram.projected']);
  } finally {
    await harness.dispose();
  }
});
