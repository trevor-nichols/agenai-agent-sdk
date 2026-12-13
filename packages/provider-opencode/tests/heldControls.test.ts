// ------------------------------------------------------------------------------------------------
//                heldControls.test.ts - Control signals never pass through a refresh's publication hold (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentRequest } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './support/harness.js';

const root = OPENCODE_TEST_SESSION;
/** OpenCode's reload read never answers within the test: output stays held throughout. */
const held = { reloadedConfigReads: Array.from({ length: 8 }, () => ({ delayMs: 600_000 })) };
const limits = { limits: { requestTimeoutMs: 20_000 } };
/** Within this, a control is processed as it arrives, long before the hold's bound. */
const PROMPTLY_MS = 3_000;
const reload: readonly OpenCodeRecordedEvent[] = [{ pauseMs: 300 } as never, { event: { type: 'config.updated', data: {} } }];
const answering = (after: readonly OpenCodeRecordedEvent[] = []) => openCodeSyntheticTurn([
  { event: { type: 'session.text.started', data: { sessionID: root, assistantMessageID: 'msg_held_control', ordinal: 0 } } },
  ...reload, ...after,
]).slice(0, -1);

/** The turn once OpenCode's text started (published before the reload), its later outputs read as the application reads them. */
async function running(session: AgentProviderSession): Promise<AgentProviderTurnExecution> {
  const execution = session.startTurn(openCodeTurn('Keep working'));
  const outputs = execution.outputs[Symbol.asyncIterator]();
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event' && next.value.event.type === 'item.started') {
      void (async () => { for (let more = await outputs.next(); !more.done; more = await outputs.next()); })().catch(() => undefined);
      return execution;
    }
  }
  return assert.fail('OpenCode did not start answering');
}

const within = async <T>(work: Promise<T>): Promise<T | 'held'> => Promise.race([work, delay(PROMPTLY_MS).then(() => 'held' as const)]);

test('an interrupt during a refresh\'s hold settles as OpenCode confirms it, not when the hold ends', { timeout: 40_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ ...held, interruptSettleMs: 200, events: [answering()] } as never, { options: limits });
  try {
    const session = await harness.createSession();
    const execution = await running(session);
    await delay(500);
    assert.ok(session.interruption.kind === 'supported');
    assert.deepEqual(await within(Promise.resolve(session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' }))),
      { status: 'completed' });
  } finally {
    await harness.dispose();
  }
});

test('a steer during a refresh\'s hold is acknowledged as delivered once OpenCode delivers it, not reported uncertain', { timeout: 40_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ ...held, steered: true, events: [answering([
    { gate: 'steer', event: { type: 'session.inbox.enqueued', data: { sessionID: root, inboxID: 'msg_peer_steer', item: { type: 'user' } } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID: root, inboxID: 'msg_peer_steer' } } },
  ])] } as never, { options: limits });
  try {
    const session = await harness.createSession();
    const execution = await running(session);
    await delay(500);
    assert.ok(session.steering.kind === 'supported');
    const steered = session.steering.steerTurn({ turnId: execution.turnId, parts: [{ type: 'text', text: 'Check the answer again' }] });
    assert.deepEqual(await within(Promise.resolve(steered).then(({ status }) => status)), 'delivered');
  } finally {
    await harness.dispose();
  }
});

test('a turn canceled during a refresh\'s hold stops OpenCode at once: its interrupt reaches OpenCode before the hold ends', { timeout: 40_000 }, async () => {
  const harness = await createOpenCodeHarness({ ...held, events: [answering()] } as never, { options: limits });
  try {
    const session = await harness.createSession();
    const abort = new AbortController();
    const execution = session.startTurn({ ...openCodeTurn('Keep working'), signal: abort.signal });
    const outputs = execution.outputs[Symbol.asyncIterator]();
    for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
      if (next.value.kind === 'event' && next.value.event.type === 'item.started') break;
    }
    void (async () => { for (let more = await outputs.next(); !more.done; more = await outputs.next()); })().catch(() => undefined);
    await delay(500);
    const canceled = performance.now();
    abort.abort();
    await until(() => harness.requests().some((entry) => entry.method === 'POST' && entry.path === `/api/session/${root}/interrupt`),
      'OpenCode to be told to stop', PROMPTLY_MS / 10);
    assert.ok(performance.now() - canceled < PROMPTLY_MS);
  } finally {
    await harness.dispose();
  }
});

test('a form another client answers during a refresh\'s hold is retired as that arrives: the late answer is refused before any write',
  { timeout: 40_000 }, async () => {
    const form = { id: 'frm_held_retired', sessionID: root, title: 'Choose', metadata: { kind: 'mcp-elicitation' },
      fields: [{ key: 'region', type: 'string', required: true }] };
    const harness = await createOpenCodeHarness({ ...held, events: [openCodeSyntheticTurn([
      { event: { type: 'form.created', data: { form } } },
      ...reload,
      { event: { type: 'form.replied', data: { id: form.id, sessionID: root, answer: { region: 'by another client' } } } },
    ]).slice(0, -1)] } as never, { options: limits });
    try {
      const session = await harness.createSession();
      const execution = session.startTurn(openCodeTurn('Choose'));
      const outputs = execution.outputs[Symbol.asyncIterator]();
      let request: AgentRequest | undefined;
      for (let next = await outputs.next(); !next.done && !request; next = await outputs.next()) {
        if (next.value.kind === 'event' && next.value.event.type === 'request.opened') request = next.value.event.payload.request;
      }
      void (async () => { for (let more = await outputs.next(); !more.done; more = await outputs.next()); })().catch(() => undefined);
      assert.ok(request?.requestKind === 'elicitation');
      await delay(800);
      const result = await within(execution.resolveRequest({ resolution: { requestKind: 'elicitation', requestId: request.requestId,
        disposition: 'answered', answers: [{ fieldId: request.fields[0]!.fieldId, kind: 'text', value: 'eu-west-1' }] } as never }));
      assert.ok(result !== 'held' && result.status === 'rejected' && result.requestState === 'unavailable', JSON.stringify(result));
      assert.deepEqual(harness.requests().filter((entry) => entry.method === 'POST' && String(entry.path).endsWith(`/form/${form.id}/reply`)), []);
    } finally {
      await harness.dispose();
    }
  });
