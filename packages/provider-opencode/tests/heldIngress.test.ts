// ------------------------------------------------------------------------------------------------
//                heldIngress.test.ts - Held publication never stops arrival: a retirement is recorded while output waits (items 3, 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentRequest } from '@agen-ai/agent-protocol';
import { AgentProviderContractError, type AgentProviderSession, type AgentProviderTurnExecution, type AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeIngressLimits } from '../src/node/ingressQueue.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, select, until } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const SLOTS = 8;
/** A session OpenCode does not know: the router asks about it when it reads it, so its lookup proves what came before was read. */
const READ_MARKER = 'ses_held_read_marker';
const message = { sessionID, assistantMessageID: 'msg_held0001', ordinal: 0 };

/** The turn's request once opened, with every later output read as the application reads it. */
async function untilOpened(session: AgentProviderSession, published: string[]): Promise<Readonly<{ execution: AgentProviderTurnExecution; request: AgentRequest }>> {
  const execution = session.startTurn(openCodeTurn('Ask'));
  const outputs = execution.outputs[Symbol.asyncIterator]();
  for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
    if (next.value.kind === 'event' && next.value.event.type === 'request.opened') {
      void (async () => {
        for (let more = await outputs.next(); !more.done; more = await outputs.next()) if (more.value.kind === 'event') published.push(more.value.event.type);
      })().catch(() => undefined);
      return { execution, request: next.value.event.payload.request };
    }
  }
  return assert.fail('the turn ended before its request opened');
}

/**
 * An open approval, then OpenCode reloads its configuration and never answers the read, streams twice as many deltas as
 * ingress has slots, retires the approval, and touches a session the router looks up; the application answers after.
 */
async function answeredAfterRetirement(limits: OpenCodeIngressLimits) {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const published: string[] = [];
  const harness = await createOpenCodeHarness({
    reloadedConfigReads: Array.from({ length: 8 }, () => ({ delayMs: 600_000 })),
    events: [openCodeSyntheticTurn([
      { event: { type: 'permission.asked', data: { id: 'per_held', sessionID, action: 'shell', resources: ['ls'], save: [] } } },
      // The approval is published before OpenCode reloads its configuration.
      { pauseMs: 500 } as never,
      { event: { type: 'config.updated', data: {} } },
      { event: { type: 'session.text.started', data: message } },
      ...Array.from({ length: 2 * SLOTS }, (_, index) => ({ event: { type: 'session.text.delta', data: { ...message, delta: `word ${index} ` } } })),
      { event: { type: 'permission.replied', data: { sessionID, requestID: 'per_held', reply: 'reject' } } },
      { event: { type: 'session.step.started', data: { sessionID: READ_MARKER, index: 0 } } },
    ]).slice(0, -1)],
  } as never, { options: { limits: { requestTimeoutMs: 20_000 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) }, ingressLimits: limits });
  try {
    const { execution, request } = await untilOpened(await harness.createSession(), published);
    await until(() => harness.requests().some((entry) => entry.path === `/api/session/${READ_MARKER}`), 'OpenCode\'s retirement to be read while output waits');
    let answered: AgentRequestResolutionResult | AgentProviderContractError;
    try {
      answered = await execution.resolveRequest({ resolution: select(request, 'once') });
    } catch (error) {
      if (!(error instanceof AgentProviderContractError)) throw error;
      answered = error;
    }
    const writes = harness.requests().filter((entry) => entry.method === 'POST' && String(entry.path).endsWith('/permission/per_held/reply'));
    return { answered, writes, published: [...published], late: diagnostics.filter(({ reasonCode }) => reasonCode === 'opencode_credential_read_late').length };
  } finally {
    await harness.dispose();
  }
}

test('while a reload read holds publication, OpenCode\'s retirement of an open approval is still read as it arrives: the answer '
  + 'given after it is refused before anything is written', { timeout: 30_000 }, async () => {
  const { answered, writes, published } = await answeredAfterRetirement({ maximumItems: SLOTS });
  assert.ok(!(answered instanceof Error) && answered.status === 'rejected' && answered.requestState === 'unavailable',
    `refused before writing, got ${answered instanceof Error ? answered.code : answered.status}`);
  assert.deepEqual(writes, []);
  assert.ok(!published.includes('content.delta'), 'the text still waits for the read');
});

test('output held past its own bound ends the wait, as its time bound would: published with a content-free warning, arrival never '
  + 'stopped, and the late answer is refused before anything is written', { timeout: 30_000 }, async () => {
  const { answered, writes, published, late } = await answeredAfterRetirement({ maximumItems: SLOTS, maximumHeldItems: 4 });
  assert.ok(answered instanceof Error ? answered.code === 'request_resolution_mismatch' : answered.status === 'rejected',
    `refused before writing, got ${answered instanceof Error ? answered.code : answered.status}`);
  assert.deepEqual(writes, []);
  assert.ok(published.includes('content.delta'), 'the text was published before the read answered');
  assert.ok(late > 0, 'a content-free warning says output left before the read answered');
});

test('output held past its bound in bytes ends the wait too, its bound in items far off', { timeout: 30_000 }, async () => {
  // Each of the sixteen deltas is a frame of a few hundred bytes; a kilobyte holds about four.
  const { published, late } = await answeredAfterRetirement({ maximumItems: SLOTS, maximumHeldItems: 1_000, maximumHeldBytes: 1_024 });
  assert.ok(published.includes('content.delta'), 'the text was published before the read answered');
  assert.ok(late > 0, 'a content-free warning says output left before the read answered');
});
