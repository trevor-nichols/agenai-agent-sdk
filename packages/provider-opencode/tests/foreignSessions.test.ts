// ------------------------------------------------------------------------------------------------
//                foreignSessions.test.ts - Requests from a session an attached OpenCode does not hold for this session's directory
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, select, until } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
/** A session OpenCode does not know: `GET /api/session/{id}` answers 404. */
const FOREIGN = 'ses_foreign_unknown_0001';

const scenario: OpenCodeScriptedScenario = { events: [openCodeSyntheticTurn([
  { event: { type: 'permission.asked', data: { id: 'per_foreign', sessionID: FOREIGN, action: 'shell', resources: ['rm -rf build'], save: ['rm *'] } } },
  { event: { type: 'form.created', data: { form: { id: 'frm_foreign', sessionID: FOREIGN, title: 'Questions', metadata: { kind: 'question' },
    fields: [{ key: 'q0', title: 'Color preference', type: 'string', options: [{ value: 'Red', label: 'Red' }], custom: true }] } } } },
  { event: { type: 'permission.asked', data: { id: 'per_root_after', sessionID, action: 'shell', resources: ['ls -la src'], save: ['ls *'] } } },
  { gate: 'permission:per_root_after', event: { type: 'permission.replied', data: { sessionID, requestID: 'per_root_after', reply: 'once' } } },
])] };

/** Runs the turn, answering its own request `once` only after `beforeAnswer` settles. */
async function runAnsweringAfter(session: AgentProviderSession, beforeAnswer: () => Promise<void>): Promise<readonly AgentEvent[]> {
  const execution = session.startTurn(openCodeTurn('Work'));
  const events: AgentEvent[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    events.push(output.event);
    if (output.event.type !== 'request.opened') continue;
    await beforeAnswer();
    assert.equal((await execution.resolveRequest({ resolution: select(output.event.payload.request, 'once') })).status, 'delivered');
  }
  return events;
}

const OWN_PROMPT = 'OpenCode asks for permission to use shell: ls -la src';

const foreignRequests = (records: readonly Readonly<Record<string, any>>[]) => records
  .filter((entry) => entry.kind === 'request' && entry.path.startsWith(`/api/session/${FOREIGN}`))
  .map((entry) => [entry.method, entry.path, entry.body ?? null])
  .sort((left, right) => String(left).localeCompare(String(right)));

test('in attach mode a request from a session outside the tree belongs to another client: it is ignored and gets no reply', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness(scenario);
  try {
    const session = await harness.createSession();
    const events = await runAnsweringAfter(session, async () => {
      await until(() => foreignRequests(harness.requests()).length === 1, 'the provider to ask OpenCode where the session belongs');
      await delay(100);
    });
    await session.close({ reason: 'other' });
    assert.deepEqual(foreignRequests(harness.requests()), [['GET', `/api/session/${FOREIGN}`, null]]);
    assert.deepEqual(ofType(events, 'request.opened').map((event) => event.payload.request.prompt), [OWN_PROMPT]);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});
