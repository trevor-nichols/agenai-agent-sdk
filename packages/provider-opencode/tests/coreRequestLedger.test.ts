// ------------------------------------------------------------------------------------------------
//                coreRequestLedger.test.ts - No reply is written for a request OpenCode retired, and one per request (D49)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentRequest } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, select, until } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
/** A session OpenCode does not know: the router asks about it when it reads it, so its lookup proves what came before was read. */
const READ_MARKER = 'ses_ledger_read_marker';

const asked = (id: string): OpenCodeRecordedEvent => ({ event: { type: 'permission.asked', data: { id, sessionID, action: 'shell', resources: ['ls'], save: [] } } });
const writes = (requests: readonly Readonly<Record<string, any>>[], id: string) => requests
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && entry.path.endsWith(`/permission/${id}/reply`)).map((entry) => entry.body.decision);

async function untilOpened(session: AgentProviderSession): Promise<Readonly<{ execution: AgentProviderTurnExecution; request: AgentRequest }>> {
  const execution = session.startTurn(openCodeTurn('Ask'));
  const outputs = execution.outputs[Symbol.asyncIterator]();
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event' && next.value.event.type === 'request.opened') return { execution, request: next.value.event.payload.request };
  }
  return assert.fail('the turn ended before its request opened');
}

// OpenCode retires the request (another client answered it) while the application has not read past `request.opened`.
for (const writer of ['the application\'s answer', 'the turn\'s refusal at close'] as const) {
  test(`${writer} is never written for a request OpenCode already retired`, { timeout: 30_000 }, async () => {
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([asked('per_retired'),
      { event: { type: 'permission.replied', data: { sessionID, requestID: 'per_retired', reply: 'reject' } } },
      { event: { type: 'session.step.started', data: { sessionID: READ_MARKER, index: 0 } } },
    ]).slice(0, -1)] });
    try {
      const session = await harness.createSession();
      const { execution, request } = await untilOpened(session);
      await until(() => harness.requests().some((entry) => entry.path === `/api/session/${READ_MARKER}`), 'OpenCode\'s retirement to be read');
      if (writer === 'the application\'s answer') {
        const result = await execution.resolveRequest({ resolution: select(request, 'once') });
        assert.ok(result.status === 'rejected' && result.requestState === 'unavailable', `refused before writing, got ${result.status}`);
      } else {
        await session.close({ reason: 'shutdown' });
      }
      assert.deepEqual(writes(harness.requests(), 'per_retired'), []);
    } finally {
      await harness.dispose();
    }
  });
}

// OpenCode ends the execution (an interrupt from another client, say) and drops its pending permission without
// `permission.replied`, while the application has not read past `request.opened`.
const CHILD = 'ses_ledger_ended_child';
for (const { owner, sessionId, ended, before } of [
  { owner: 'the bound session', sessionId: sessionID, ended: 'session.execution.interrupted', before: [] },
  { owner: 'a subagent', sessionId: CHILD, ended: 'session.execution.failed', before: [
    { event: { type: 'session.created', data: { sessionID: CHILD, parentID: sessionID, title: 'Look around' } } },
    { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
  ] },
] satisfies readonly Readonly<{ owner: string; sessionId: string; ended: string; before: readonly OpenCodeRecordedEvent[] }>[]) {
  test(`an answer to a request of ${owner} whose execution OpenCode ended is refused before anything is written`, { timeout: 30_000 }, async () => {
    const id = `per_ended_${sessionId === sessionID ? 'root' : 'child'}`;
    const harness = await createOpenCodeHarness({ unknownRequests: [id], events: [openCodeSyntheticTurn([...before,
      { event: { type: 'permission.asked', data: { id, sessionID: sessionId, action: 'shell', resources: ['ls'], save: [] } } },
      { event: { type: ended, data: { sessionID: sessionId } } },
      { event: { type: 'session.step.started', data: { sessionID: READ_MARKER, index: 0 } } },
    ]).slice(0, -1)] });
    try {
      const session = await harness.createSession();
      const { execution, request } = await untilOpened(session);
      await until(() => harness.requests().some((entry) => entry.path === `/api/session/${READ_MARKER}`), 'the execution\'s end to be read');
      const result = await execution.resolveRequest({ resolution: select(request, 'once') });
      assert.ok(result.status === 'rejected' && result.requestState === 'unavailable', `refused before writing, got ${result.status}`);
      assert.deepEqual(writes(harness.requests(), id), []);
    } finally {
      await harness.dispose();
    }
  });
}

test('teardown\'s refusal joins an answer still in flight: OpenCode receives one reply', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeAttachHarness({ replies: { per_in_flight: 'slow' }, events: [openCodeSyntheticTurn([asked('per_in_flight'),
    { gate: 'permission:per_in_flight', event: { type: 'permission.replied', data: { sessionID, requestID: 'per_in_flight', reply: 'once' } } },
  ]).slice(0, -1)] });
  try {
    const session = await harness.createSession();
    const { execution, request } = await untilOpened(session);
    const answer = execution.resolveRequest({ resolution: select(request, 'once') });
    await until(() => writes(harness.requests(), 'per_in_flight').length > 0, 'the answer to reach OpenCode');
    await session.close({ reason: 'shutdown' });
    assert.equal((await answer).status, 'delivered');
    assert.deepEqual(writes(harness.requests(), 'per_in_flight'), ['once']);
  } finally {
    await harness.dispose();
  }
});
