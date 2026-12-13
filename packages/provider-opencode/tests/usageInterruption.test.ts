// ------------------------------------------------------------------------------------------------
//                usageInterruption.test.ts - Usage received before a broken observation is published (R5)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentTokenCount } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_usage_interruption_child';
const tokens = (input: number, output: number) => ({ input, output, reasoning: 0, cache: { read: 0, write: 0 } });

function turn(inbox: string, body: readonly (OpenCodeRecordedEvent | Readonly<Record<string, unknown>>)[]) {
  return [
    { gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { inboxID: inbox, sessionID, item: { type: 'user', payload: { text: 'go' } } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: inbox } } },
    ...body,
  ];
}

const value = (count: AgentTokenCount | undefined) => (count?.kind === 'at_least' ? count.value : count?.kind);

test('usage OpenCode reported before the observation broke is published as a lower bound before the series ends', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ persistReplay: true, events: [[
    ...turn('msg_usage_first', [
      { event: { type: 'session.usage.updated', data: { sessionID, tokens: tokens(100, 10) } } },
      { event: { type: 'session.created', data: { sessionID: CHILD, parentID: sessionID, title: 'Look around' } } },
      { event: { type: 'session.usage.updated', data: { sessionID: CHILD, tokens: tokens(50, 5) } } },
      { dropStream: true },
    ]),
    ...turn('msg_usage_second', [
      { event: { type: 'session.usage.updated', data: { sessionID, tokens: tokens(130, 13) } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID } } },
    ]),
  ]] });
  try {
    const session = await harness.createSession();
    const first: AgentEvent[] = [];
    await assert.rejects((async () => {
      for await (const output of session.startTurn(openCodeTurn('Work', '1')).outputs) if (output.kind === 'event') first.push(output.event);
    })(), { name: 'ProviderTurnUncertaintyError' });
    const observed = first.flatMap((event) => event.type === 'usage.observed' ? [event.payload] : []);
    assert.equal(observed.length, 1);
    const measurement = observed[0]!.measurement;
    assert.equal(measurement.kind, 'snapshot', 'the received totals, not an empty checkpoint');
    if (measurement.kind !== 'snapshot') return;
    assert.deepEqual([value(measurement.counters.inputTokens), value(measurement.counters.outputTokens)], [150, 15]);
    assert.ok(measurement.counters.inputTokens.kind === 'at_least' && measurement.counters.inputTokens.reasons.includes('observation_interrupted'));

    // An uncertain turn leaves the session unusable; the application resumes it on a new server.
    await session.close({ reason: 'other' });
    const resumed = await harness.resumeSession();
    const second: AgentEvent[] = [];
    for await (const output of resumed.startTurn(openCodeTurn('Work again', '2')).outputs) if (output.kind === 'event') second.push(output.event);
    assert.equal(harness.requests().filter((entry) => entry.kind === 'launch').length, 2, 'the next turn ran on a new server');
    const next = second.flatMap((event) => event.type === 'usage.observed' ? [event.payload.measurement] : []).at(-1);
    assert.ok(next?.kind === 'snapshot');
    assert.deepEqual([value(next.counters.inputTokens), value(next.counters.outputTokens)], [30, 3], 'only tokens added after the lower bound');
  } finally {
    await harness.dispose();
  }
});
