// ------------------------------------------------------------------------------------------------
//                compactionResult.test.ts - Review 32 A P1s 4 and 5: a compaction returns after its callbacks, its usage before it, and carries OpenCode's summary
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeHarness, until } from './support/harness.js';

type Session = Awaited<ReturnType<Awaited<ReturnType<typeof createOpenCodeHarness>>['createSession']>>;
const LIMITS = { serverStartTimeoutMs: 700, requestTimeoutMs: 900, terminationGraceMs: 60 };

function compact(session: Session, id: string, onOutput: (output: AgentProviderOutput) => void | Promise<void>) {
  if (session.operations.kind !== 'supported') throw new Error('operations unsupported');
  return session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId(id), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId(`observe-${id}`), onOutput,
  });
}

test('review 32 A P1-5: a manual compaction returns OpenCode\'s own summary as its result\'s text', { timeout: 15_000 }, async () => {
  const events = readOpenCodeRecording('compaction');
  const summary = events.find(({ event }) => event.type === 'session.compaction.ended')?.event.data.text as string;
  assert.equal(summary.length, 1_064);
  const harness = await createOpenCodeHarness({ events: [events] } as never);
  try {
    const result = await compact(await harness.createSession(), 'recorded-summary', () => undefined);
    assert.deepEqual({ status: result.status, outputText: result.outputText }, { status: 'completed', outputText: summary });
  } finally {
    await harness.dispose();
  }
});

for (const native of [true, false]) {
  test(`review 32 A P1-4, ${native ? 'the provider\'s session' : 'through the runtime'}: close while the application holds a compaction's callback`, { timeout: 15_000 }, async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = await createOpenCodeHarness({ events: [readOpenCodeRecording('compaction')] } as never, { ...(native ? { native: true } : {}), options: { limits: LIMITS } } as never);
    const seen: string[] = [];
    let operating: Promise<string> | undefined;
    try {
      const session = await harness.createSession();
      operating = Promise.resolve(compact(session, `held-${native}`, async (output) => {
        if (output.kind !== 'event') return;
        seen.push(output.event.type);
        if (output.event.type !== 'item.completed') return;
        entered.resolve();
        await release.promise;
      })).then((result) => { seen.push(`returned ${result.status}`); return result.status; }, () => { seen.push('rejected'); return 'rejected'; });
      await entered.promise;
      const closing = Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: { reasonCode?: string }) => error.reasonCode);
      if (native) assert.equal(await closing, 'closed');
      const held = await Promise.race([operating, delay(300, 'pending')]);
      release.resolve();
      await operating;
      await delay(40);
      // The runtime ends its delivery while the application callback is held.
      assert.deepEqual({ held, seen: seen.slice(seen.indexOf('item.completed')) }, { held: native ? 'pending' : 'rejected',
        seen: native ? ['item.completed', 'usage.observed', 'returned completed'] : ['item.completed', 'rejected'] }, JSON.stringify(seen));
      await closing;
    } finally {
      release.resolve();
      await operating;
      await harness.dispose().catch(() => undefined);
    }
  });
}

test('review 33 A P1-3: a compaction whose callback refuses output once close began ends as the session\'s stop, never completed', { timeout: 15_000 }, async () => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ events: [readOpenCodeRecording('compaction')] },
    { native: true, options: { limits: LIMITS, onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode) } });
  let operating: Promise<string> | undefined;
  try {
    const session = await harness.createSession();
    operating = Promise.resolve(compact(session, 'refused-on-close', async (output) => {
      if (output.kind !== 'event' || output.event.type !== 'item.completed') return;
      entered.resolve();
      await release.promise;
      throw new DOMException('The output consumer closed', 'AbortError');
    })).then((result) => result.status, (error: { reasonCode?: string; name?: string }) => error.reasonCode ?? error.name ?? 'rejected');
    await entered.promise;
    const closed = await Promise.resolve(session.close({ reason: 'idle' })).then(() => 'closed', (error: { reasonCode?: string }) => error.reasonCode);
    release.resolve();
    assert.deepEqual({ closed, outcome: await operating }, { closed: 'closed', outcome: 'opencode_provider_session_closed' });
    await until(() => diagnostics.includes('opencode_application_callback_failed'), 'the callback rejection was reported');
    assert.deepEqual(diagnostics.filter((code) => code === 'opencode_application_callback_failed'), ['opencode_application_callback_failed']);
  } finally {
    release.resolve();
    await operating;
    await harness.dispose().catch(() => undefined);
  }
});
